import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { project } from "../../integrations/sonarqube/fixtures/analysis.js";
import { startWorkflow, inspectWorkflow, resumeWorkflow, openShift, tickShift } from "../index.js";
import { demoTarget, demoFinding } from "../offline.js";
import { fixture } from "./fixtures.js";

const unsupported = { ...demoFinding, key: "other", rule: "typescript:S7773", message: "Prefer Number.parseFloat over parseFloat." };

test("a persisted S7773 plan grants no repair authority to the offline demo", async t => {
  const { options, read } = await fixture(t, [{ ...unsupported, message: "Prefer Number.parseInt over parseInt." }]);
  const result = await startWorkflow(demoTarget, options, "number");
  assert.equal(result.status, "partial");
  assert.equal(result.attempts, 0);
  const { checkpoint, artifacts, channels } = await read("number");
  assert.equal(checkpoint.tasks[0].objective, "typescript:S7773: Qualify global parseInt as Number.parseInt");
  assert.equal(checkpoint.tasks[0].error?.code, "AUTHORIZATION_REQUIRED");
  assert.deepEqual(artifacts, []);
  assert.equal(channels?.dashboard.metrics.verified, 0);
  assert.deepEqual(await resumeWorkflow("number", options), result);
});

test("the serial Omega graph reports only independently verified artifacts and keeps private data out of logs", async t => {
  const { root, options, read, calls } = await fixture(t);
  const result = await startWorkflow(demoTarget, options, "complete");
  assert.equal(result.status, "succeeded");
  assert.equal(result.verified, 1);
  assert.deepEqual(await inspectWorkflow("complete", root), result);
  const { checkpoint, artifacts, omega, channels, logs } = await read("complete");
  assert.equal(omega?.phase, "finished");
  assert.deepEqual(checkpoint.events.filter(e => e.status === "succeeded").map(e => e.step.agent), [
    "repository-scanner", "task-planner", "code-repair", "quality-verifier", "morning-report-generator"
  ]);
  assert.ok(checkpoint.events.every(e => e.workflowRunId === result.run.workflowRunId && e.traceId === result.run.traceId));
  assert.equal(checkpoint.verifications[0].patchRef, artifacts[0].patchRef);
  assert.equal(channels?.dashboard.report.verified[0].patchRef, artifacts[0].patchRef);
  assert.equal(channels?.dashboard.report.verified[0].commitRef, undefined);
  assert.match(channels!.email.text, /1 verified/);
  assert.ok(logs.some(row => row.check === "typescript" && row.status === "passed"));
  const file = (name: string) => readFile(join(root, "complete", name), "utf8");
  const dashboard = JSON.parse(await file("dashboard.json"));
  assert.deepEqual(dashboard.report, channels!.dashboard.report);
  for (const name of ["events.jsonl", "evidence.json"]) {
    const text = await file(name);
    assert.doesNotMatch(text, /value\.ts|const value|Extra semicolon/);
    for (const line of text.trim().split("\n")) JSON.parse(line);
  }
  assert.equal(calls.length, 5);
  assert.deepEqual(await resumeWorkflow("complete", options), result);
  assert.equal(calls.length, 5);
  await assert.rejects(startWorkflow(demoTarget, options, "complete"), { code: "EEXIST" });
});

test("empty, unsupported and unauthorized are distinct and never infer a repair grant", async t => {
  for (const [name, rows] of [["empty", []], ["unsupported", [unsupported]], ["blocked", [demoFinding]]] as const) {
    const { options, read } = await fixture(t, [...rows]);
    const result = await startWorkflow(demoTarget, { ...options, authorize: undefined }, name);
    assert.equal(result.status, name === "empty" ? "succeeded" : "partial");
    assert.equal(result.attempts, 0);
    const { checkpoint, channels, exclusions } = await read(name);
    assert.equal(channels!.dashboard.metrics.verified, 0);
    if (name === "blocked") assert.equal(checkpoint.tasks[0].error?.code, "AUTHORIZATION_REQUIRED");
    if (name === "unsupported") assert.equal(exclusions[0].code, "UNSUPPORTED");
  }
});

test("isolated grant failure preserves queue priority, deduplicates tasks and permits partial completion", async t => {
  const first = { ...demoFinding, severity: "MAJOR", key: "first", component: `${project}:first.ts` };
  const { options, read } = await fixture(t, [demoFinding, first, demoFinding, unsupported]);
  const result = await startWorkflow(demoTarget, options, "partial");
  assert.equal(result.status, "partial");
  assert.equal(result.verified, 1);
  const state = await read("partial");
  assert.deepEqual(state.checkpoint.tasks.map(task => [task.issue.filePath, task.status]), [
    ["first.ts", "waiting"], ["value.ts", "succeeded"]
  ]);
  assert.equal(state.channels?.dashboard.metrics.unplanned, 1);
  assert.equal(state.channels?.dashboard.report.unresolved.length, 1);
});

test("a real failing candidate test cannot be promoted by a successful tool result or retried as a repair", async t => {
  const { options, read } = await fixture(t);
  const result = await startWorkflow(demoTarget, { ...options, async authorize(input, signal) {
    const grant = await options.authorize!(input, signal);
    return { ...grant!, tests: [file => file.text.endsWith(";;\n")] };
  } }, "regression");
  const state = await read("regression");
  assert.equal(result.status, "failed");
  assert.equal(result.verified, 0);
  assert.equal(result.attempts, 1);
  assert.equal(state.channels?.dashboard.report.errors[0].code, "REGRESSION");
  assert.equal(state.checkpoint.tasks[0].status, "failed");
});

test("transient repair retries honor the original budget, stable identity and eventually stop", async t => {
  const { options, read } = await fixture(t);
  const result = await startWorkflow(demoTarget, { ...options, async authorize(input, signal) {
    const grant = (await options.authorize!(input, signal))!;
    return { ...grant, workspace: { ...grant.workspace, async read() {
      throw Object.assign(new Error("secret backend message"), { code: "EBUSY" });
    } } };
  } }, "busy");
  const { checkpoint, channels } = await read("busy");
  assert.equal(result.status, "failed");
  assert.deepEqual(checkpoint.repairs.map(item => item.retryCount), [0, 1, 2]);
  assert.equal(new Set(checkpoint.repairs.map(item => item.taskId)).size, 1);
  assert.equal(checkpoint.verifications.length, 0);
  assert.equal(channels?.dashboard.metrics.taskRetries, 2);
  assert.equal(channels?.dashboard.report.unresolved[0].error?.retryable, false);
  assert.doesNotMatch(JSON.stringify(checkpoint), /secret backend/);
});

test("scan failure and cancellation still produce genuine zero-repair reports without a fixture fallback", async t => {
  const { options, read, calls } = await fixture(t);
  const failure = await startWorkflow(demoTarget, { ...options, transport: { ...options.transport, env: {} } }, "failed");
  assert.equal(failure.status, "failed");
  assert.equal((await read("failed")).channels?.dashboard.report.errors[0].code, "CONFIGURATION");
  const controller = new AbortController();
  controller.abort();
  const cancelled = await startWorkflow(demoTarget, { ...options, signal: controller.signal }, "cancelled");
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await read("cancelled")).channels?.dashboard.report.errors[0].code, "CANCELLED");
  assert.equal(calls.length, 0);
});

test("a blocked grant times out without starting a repair", async t => {
  const { options, read } = await fixture(t);
  const result = await startWorkflow(demoTarget, { ...options, stageTimeoutMs: 250,
    authorize: () => new Promise(() => {}) }, "timeout");
  assert.equal(result.attempts, 0);
  assert.equal((await read("timeout")).checkpoint.tasks[0].error?.code, "TIMEOUT");
});

test("email failure cannot erase the dashboard or cause redelivery, including private error details", async t => {
  const { options, root, read } = await fixture(t);
  const deliveries: string[] = [];
  const result = await startWorkflow(demoTarget, { ...options, async deliverEmail(draft, context) {
    const dashboard = JSON.parse(await readFile(join(root, "digest", "dashboard.json"), "utf8"));
    if (dashboard.metrics.verified === 1 && draft.text.includes("1 verified")) deliveries.push(context.deliveryId);
    throw new Error("sensitive-provider-details");
  } }, "digest");
  assert.equal(result.verified, 1);
  assert.equal(result.delivery, "failed");
  assert.equal(result.status, "succeeded");
  await resumeWorkflow("digest", { ...options, async deliverEmail() { deliveries.push("duplicate"); } });
  assert.deepEqual(deliveries, ["digest:morning"]);
  assert.doesNotMatch(JSON.stringify(await read("digest")), /sensitive-provider-details/);
});

test("credential-like finding text is not persisted or forwarded", async t => {
  const { options, root } = await fixture(t, [{ ...demoFinding, message: "Bearer " + demoFinding.key }]);
  const { status } = await startWorkflow(demoTarget, options, "private");
  assert.equal(status, "failed");
  const dir = join(root, "private");
  for (const name of await readdir(dir)) assert.ok(!(await readFile(join(dir, name), "utf8")).includes(demoFinding.key));
});

test("an explicitly opened shift runs one due tick, not a second or another branch", async t => {
  const { options, calls } = await fixture(t, []);
  await assert.rejects(openShift(demoTarget, options, 1), /cadence/);
  const id = await openShift(demoTarget, options);
  assert.equal((await tickShift(id, demoTarget, options)).action, "started");
  assert.equal((await tickShift(id, demoTarget, options)).action, "not_due");
  await assert.rejects(tickShift(id, { ...demoTarget, branch: "other" }, options), /identity/);
  assert.equal(calls.length, 5);
});
