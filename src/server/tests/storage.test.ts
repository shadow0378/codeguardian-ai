import assert from "node:assert/strict";
import { link, mkdir, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { claim } from "../../integrations/email/records.js";
import { startWorkflow } from "../../workflow/index.js";
import { demoTarget } from "../../workflow/offline.js";
import { fixture } from "../../workflow/tests/fixtures.js";
import { requirePrivateFile } from "../readers/files.js";
import { checked } from "../validation.js";
import { api, publish, scanning } from "./fixtures.js";

test("unpublished views are ignored, but broken digests, unsafe identities and inconsistent reports fail closed", async t => {
  const { root, options, read } = await fixture(t, []);
  const { get, failure } = await api(t, root);
  await mkdir(join(root, "schedule"));
  await writeFile(join(root, "schedule", "schedule.json"), "{}");
  await writeFile(join(root, "schedule", "dashboard.json"), "{}");
  assert.deepEqual(await get("/api/runs"), { items: [], nextCursor: null });
  await failure("/api/runs/schedule", 404, "RUN_NOT_FOUND");
  await startWorkflow(demoTarget, options, "valid");
  const file = await publish(root, scanning("bad"));
  await writeFile(file, JSON.stringify({ digest: "invalid", state: scanning("bad") }));
  for (const route of ["/api/runs", "/api/runs/latest", "/api/runs/bad"]) await failure(route, 503, "DATA_UNAVAILABLE");
  assert.equal((await get<"run">("/api/runs/valid")).status, "succeeded");
  for (const state of [scanning("other"), { ...scanning("bad"), branch: "/private/checkout" },
    { ...scanning("bad"), branch: "../secret" }, { ...scanning("bad"), branch: "Bearer private" }]) {
    await publish(root, state, "bad");
    await failure("/api/runs/bad", 503, "DATA_UNAVAILABLE");
  }
  const valid = await read("valid");
  const dashboard = valid.channels!.dashboard;
  dashboard.metrics.verified = 9;
  await publish(root, valid);
  await failure("/api/runs/valid/report", 503, "DATA_UNAVAILABLE");
  dashboard.metrics.verified = 0;
  Object.assign(dashboard.report, { run: { ...dashboard.report.run, workflowRunId: "wrong" } });
  await publish(root, valid);
  await failure("/api/runs/valid/report", 503, "DATA_UNAVAILABLE");
  assert.throws(() => checked("health", Object.assign({ status: "ok" as const, checkedAt: new Date().toISOString() }, { path: root })));
});

test("non-regular, symbolic and multiply linked metadata always fail; large reads are bounded", async t => {
  const regular = { isFile: () => true, isSymbolicLink: () => false, nlink: 1n };
  assert.throws(() => requirePrivateFile({ ...regular, isFile: () => false }));
  assert.throws(() => requirePrivateFile({ ...regular, isSymbolicLink: () => true }));
  assert.throws(() => requirePrivateFile({ ...regular, nlink: 2n }));
  const { root } = await fixture(t);
  const { failure } = await api(t, root);
  const file = await publish(root, scanning("local"));
  await truncate(file, 32 * 1024 * 1024 + 1);
  await failure("/api/runs/local", 503, "DATA_UNAVAILABLE");
});

test("reject linked directories at the runs root and below it", async t => {
  const { root } = await fixture(t);
  const runs = join(root, "runs");
  await publish(runs, scanning("local"));
  const { failure } = await api(t, runs);
  const type = process.platform === "win32" ? "junction" : "dir";
  try {
    await symlink(join(runs, "local"), join(runs, "escape"), type);
    await symlink(runs, join(root, "linked"), type);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("Host denied directory link creation");
    throw error;
  }
  await failure("/api/runs/escape", 503, "DATA_UNAVAILABLE");
  await failure("/api/runs", 503, "DATA_UNAVAILABLE");
  const linked = await api(t, join(root, "linked"));
  await linked.failure("/api/runs/local", 503, "DATA_UNAVAILABLE");
});

test("reject hard-linked checkpoints and digest claims", async t => {
  const { root } = await fixture(t);
  const runs = join(root, "runs");
  const file = await publish(runs, scanning("local"));
  const { failure, get, emailRoot } = await api(t, runs);
  const alias = join(root, "alias");
  try {
    await link(file, alias);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("Host denied hard-link creation");
    throw error;
  }
  await failure("/api/runs/local", 503, "DATA_UNAVAILABLE");
  await rm(alias);
  const owner = await claim(emailRoot, "digest", "local");
  owner!.finish();
  const record = join(emailRoot, (await readdir(emailRoot))[0]);
  await link(record, alias);
  await failure("/api/runs/local/email-status", 503, "DATA_UNAVAILABLE");
  assert.equal((await get<"run">("/api/runs/local")).delivery, "disabled");
});

test("digest lookup ignores tests and distinguishes missing, zero attempts, interrupted and unreadable claims", async t => {
  const { root } = await fixture(t);
  const { get, emailRoot } = await api(t, root);
  await publish(root, scanning("mail"));
  const read = async () => (await get<"email-status">("/api/runs/mail/email-status")).digest;
  const testOnly = await claim(emailRoot, "test", "mail");
  testOnly!.finish();
  assert.deepEqual(await read(), { status: "not_found", attempts: null, updatedAt: null });
  const owner = await claim(emailRoot, "digest", "mail");
  const active = await read();
  assert.equal(active.status, "in_progress");
  assert.equal(active.attempts, 0);
  assert.ok(active.updatedAt);
  owner!.finish();
  assert.deepEqual(await read(), { status: "uncertain", attempts: 0, updatedAt: active.updatedAt });
  const record = join(emailRoot, (await readdir(emailRoot)).find(name => name.startsWith("digest-"))!);
  for (const invalid of ["{", Buffer.from([0xff, 0xfe]), JSON.stringify({ status: "accepted", attempts: 99, updatedAt: active.updatedAt }),
    JSON.stringify({ status: "accepted", attempts: 1, updatedAt: "not a timestamp" })]) {
    await writeFile(record, invalid);
    assert.deepEqual(await read(), { status: "uncertain", attempts: null, updatedAt: null });
  }
});

test("unsafe locations, arbitrary recommendations, objectives, messages and error codes are withheld", async t => {
  const { root, options, read } = await fixture(t);
  const { get } = await api(t, root);
  await startWorkflow(demoTarget, { ...options, authorize: undefined }, "private");
  const state = await read("private");
  const task = state.checkpoint.tasks[0];
  const filePath = "C:/private/checkout.ts";
  const issue = { ...task.issue, filePath, description: "sensitive-source" };
  state.checkpoint.issues[0] = issue;
  state.checkpoint.tasks[0] = { ...task, issue, objective: "sensitive-source", error: {
    code: "PRIVATE_PROVIDER_VALUE", retryable: false, message: "sensitive-source" } };
  Object.assign(state.channels!.dashboard.report, { summary: "sensitive-source", nextSteps: [
    `Resolve the outstanding prerequisite for ${filePath}.`, "user@private.invalid", "raw <script>" ] });
  await publish(root, state);
  const { tasks } = await get<"tasks">("/api/runs/private/tasks");
  assert.equal(tasks[0].issue.filePath, null);
  assert.equal(tasks[0].issue.line, null);
  assert.equal(tasks[0].objective, null);
  assert.deepEqual(tasks[0].error, { code: "UNCLASSIFIED", retryable: false });
  const report = await get<"report">("/api/runs/private/report");
  assert.equal(report.summary, null);
  assert.deepEqual(report.nextSteps, [null, null, null]);
  assert.doesNotMatch(JSON.stringify({ tasks, report }), /C:|checkout|sensitive-source|@|script|PRIVATE_PROVIDER_VALUE/);
});

test("tasks collapse identical replay rows and refuse conflicting outcomes for the same attempt", async t => {
  const { root, options, read } = await fixture(t);
  const { get, failure } = await api(t, root);
  await startWorkflow(demoTarget, options, "replay");
  const state = await read("replay");
  const [repair] = state.checkpoint.repairs;
  state.checkpoint.repairs.push(repair);
  await publish(root, state);
  assert.equal((await get<"tasks">("/api/runs/replay/tasks")).tasks.length, 1);
  state.checkpoint.repairs.push({ ...repair, outcome: { status: "failed", error: {
    code: "NO_MATCH", message: "Conflicting repair", retryable: false } } });
  await publish(root, state);
  await failure("/api/runs/replay/tasks", 503, "DATA_UNAVAILABLE");
});
