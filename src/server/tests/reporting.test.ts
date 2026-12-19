import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { startWorkflow, resumeWorkflow } from "../../workflow/index.js";
import { demoTarget } from "../../workflow/offline.js";
import { fixture } from "../../workflow/tests/fixtures.js";
import { api, publish, scanning } from "./fixtures.js";

test("a persisted offline run serves the real report and all five agents without exposing private views or writing", async t => {
  const { root, options, read } = await fixture(t);
  await startWorkflow(demoTarget, options, "complete");
  const state = await read("complete");
  const dir = join(root, "complete");
  for (const file of ["dashboard.json", "events.jsonl", "evidence.json", "writer.sqlite"]) await rm(join(dir, file));
  const snapshot = async () => Promise.all((await readdir(dir)).sort().map(async name => [name, await readFile(join(dir, name))]));
  const original = await snapshot();
  const { get } = await api(t, root);
  const path = "/api/runs/complete";
  const run = await get<"run">(path);
  assert.equal(run.endedAt, state.endedAt);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.totals, { findings: 1, tasks: 1, verified: 1, unresolved: 0 });
  const report = await get<"report">(`${path}/report`);
  const saved = state.channels!.dashboard;
  assert.deepEqual(report.metrics, saved.metrics);
  assert.equal(report.summary, saved.report.summary);
  const { taskId, retryCount } = state.checkpoint.tasks[0];
  assert.deepEqual(report.verified, [{ taskId, retryCount }]);
  const { agents } = await get<"agents">(`${path}/agents`);
  assert.deepEqual(agents.map(row => row.agent), ["repository-scanner", "task-planner", "code-repair", "quality-verifier", "morning-report-generator"]);
  assert.ok(agents.every(row => row.events > 0 && row.lastStatus === "succeeded"));
  const { tasks } = await get<"tasks">(`${path}/tasks`);
  assert.equal(tasks[0].issue.filePath, "value.ts");
  assert.equal(tasks[0].repairStatus, "succeeded");
  assert.deepEqual(tasks[0].verification?.checks, state.checkpoint.verifications[0].checks.map(({ name, status }) => ({ name, status })));
  const events = await get<"events">(`${path}/events`);
  assert.equal(events.items.length, state.checkpoint.events.length);
  const metadata = await get<"recovery">(`${path}/recovery`);
  assert.deepEqual(metadata.recovery, { recovered: [], resumptions: [] });
  assert.equal(metadata.nextStep, null);
  assert.deepEqual(await get(`${path}/email-status`), { workflowRunId: "complete", delivery: "disabled",
    digest: { status: "not_found", attempts: null, updatedAt: null } });
  const text = JSON.stringify([run, report, agents, tasks, events, metadata]);
  assert.doesNotMatch(text, /patchRef|patch:sha256|changedFiles|const value|Extra semicolon|traceId|omegaRunId|details|description|message|html/i);
  assert.ok(!text.includes(state.checkpoint.run.traceId));
  assert.deepEqual(await snapshot(), original);
  assert.deepEqual(await readdir(root), ["complete"]);
});

test("interrupted repair is readable while locked, then resume records the host restart without inventing a retry", async t => {
  const { root, options } = await fixture(t);
  const { get, failure } = await api(t, root);
  const path = "/api/runs/pause";
  let active;
  await assert.rejects(startWorkflow(demoTarget, { ...options, async onCheckpoint(stage) {
    if (stage !== "repair") return;
    active = await get<"run">(path);
    throw new Error("Stop for recovery");
  } }, "pause"));
  const paused = await get<"run">(path);
  assert.deepEqual(active, paused);
  assert.equal(paused.status, "running");
  assert.equal(paused.endedAt, null);
  assert.equal(paused.nextStep?.agent, "quality-verifier");
  assert.equal(paused.totals, null);
  await failure(`${path}/report`, 409, "REPORT_NOT_READY");
  const prior = await get<"recovery">(`${path}/recovery`);
  assert.equal(prior.recovery, null);
  assert.deepEqual(prior.workflowResumedAt, []);
  const { tasks } = await get<"tasks">(`${path}/tasks`);
  assert.equal(tasks[0].repairStatus, "succeeded");
  assert.equal(tasks[0].verification, null);
  const { agents } = await get<"agents">(`${path}/agents`);
  assert.deepEqual(agents[3], { agent: "quality-verifier", events: 0, failedEvents: 0, retryEvents: 0, lastAt: null, lastStatus: null });
  await resumeWorkflow("pause", options);
  const after = await get<"recovery">(`${path}/recovery`);
  assert.equal(after.workflowResumedAt.length, 1);
  assert.deepEqual(after.recovery, { recovered: [], resumptions: [] });
  assert.equal((await get<"report">(`${path}/report`)).metrics.verified, 1);
});

test("partial, failed, cancelled and empty runs preserve statuses, errors and measured zeroes", async t => {
  const { root, options, read } = await fixture(t);
  const { get } = await api(t, root);
  await startWorkflow(demoTarget, { ...options, authorize: undefined }, "partial");
  const partial = await get<"run">("/api/runs/partial");
  assert.equal(partial.status, "partial");
  const row = (await get<"tasks">("/api/runs/partial/tasks")).tasks[0];
  assert.equal(row.status, "waiting");
  assert.deepEqual(row.error, { code: "AUTHORIZATION_REQUIRED", retryable: false });
  assert.equal(row.repairStatus, null);
  const report = await get<"report">("/api/runs/partial/report");
  assert.deepEqual(report.unresolved, [{ taskId: row.taskId, retryCount: 0 }]);
  assert.deepEqual(report.nextSteps, (await read("partial")).channels!.dashboard.report.nextSteps);
  await startWorkflow(demoTarget, { ...options, transport: { ...options.transport, env: {} } }, "failed");
  await startWorkflow(demoTarget, { ...options, signal: AbortSignal.abort() }, "cancelled");
  const empty = await fixture(t, []);
  await startWorkflow(demoTarget, { ...empty.options, root }, "empty");
  for (const [id, status, code] of [["failed", "failed", "CONFIGURATION"], ["cancelled", "cancelled", "CANCELLED"],
    ["empty", "succeeded", undefined]]) {
    const run = await get<"run">(`/api/runs/${id}`);
    assert.equal(run.status, status);
    assert.deepEqual(run.totals, { findings: 0, tasks: 0, verified: 0, unresolved: 0 });
    const saved = await get<"report">(`/api/runs/${id}/report`);
    assert.equal(saved.errors[0]?.code, code);
    assert.equal(saved.metrics.verified, 0);
  }
});

test("only the current attempt is shown during retry; a verified later attempt is recorded as recovery", async t => {
  const { root, options } = await fixture(t);
  const { get } = await api(t, root);
  await assert.rejects(startWorkflow(demoTarget, { ...options,
    async authorize(input, signal) {
      const grant = (await options.authorize!(input, signal))!;
      return { ...grant, workspace: { ...grant.workspace, async read() {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      } } };
    },
    onCheckpoint(stage) { if (stage === "repair") throw new Error("Pause before retry"); }
  }, "retry"));
  const task = (await get<"tasks">("/api/runs/retry/tasks")).tasks[0];
  assert.equal(task.status, "retrying");
  assert.equal(task.retryCount, 1);
  assert.equal(task.repairStatus, null);
  assert.equal(task.verification, null);
  await resumeWorkflow("retry", options);
  const { recovery } = await get<"recovery">("/api/runs/retry/recovery");
  assert.deepEqual(recovery?.recovered, [{ taskId: task.taskId, failedAttempt: 0, verifiedAttempt: 1 }]);
  const { metrics } = await get<"report">("/api/runs/retry/report");
  assert.equal(metrics.repairAttempts, 2);
  assert.equal(metrics.taskRetries, 1);
  assert.equal(metrics.retryEvents, 1);
});

test("event pages collapse replays, preserve ties, and distinguish a missing cursor from a conflicting replay", async t => {
  const { root } = await fixture(t);
  const state = scanning("events");
  const { traceId, workflowRunId, startedAt } = state.checkpoint.run;
  const a = { traceId, workflowRunId, timestamp: startedAt, eventId: randomUUID(), step: { agent: "repository-scanner" as const },
    status: "running" as const, message: "Private log" };
  const b = { ...a, eventId: randomUUID(), status: "retrying" as const };
  const c = { ...a, eventId: randomUUID(), status: "failed" as const, timestamp: "2026-01-05T00:00:01.000Z",
    error: { code: "INTERNAL_DIAGNOSTIC", retryable: false, message: "Private log" } };
  state.checkpoint.events.push(c, a, b, a);
  await publish(root, state);
  const { get, failure } = await api(t, root);
  const path = "/api/runs/events/events";
  const first = await get<"events">(`${path}?limit=2`);
  assert.deepEqual(first.items.map(item => item.eventId), [a.eventId, b.eventId]);
  assert.equal(first.nextCursor, b.eventId);
  const second = await get<"events">(`${path}?cursor=${first.nextCursor}`);
  assert.deepEqual(second.items.map(item => item.eventId), [c.eventId]);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(second.items[0].error, { code: "UNCLASSIFIED", retryable: false });
  const scanner = (await get<"agents">("/api/runs/events/agents")).agents[0];
  assert.deepEqual(scanner, { agent: "repository-scanner", events: 3, failedEvents: 1, retryEvents: 1, lastStatus: "failed", lastAt: c.timestamp });
  await failure(`${path}?cursor=${randomUUID()}`, 409, "STALE_CURSOR");
  state.checkpoint.events.push({ ...a, message: "conflict" });
  await publish(root, state);
  await failure(path, 503, "DATA_UNAVAILABLE");
});
