import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import { prepareBackendEvidence } from "../backend-evidence.js";
import { backendBuildDigest, backendImageDefinition } from "../backend-image.js";
import { backendTests } from "../backend-inventory.js";
import { prepareBackend } from "../backend-profile.js";
import { collectFramework } from "../backend-reporter.js";
import { compilationResult, rehearseBackend, syntheticBackendHarness, syntheticBackendReview } from "../backend-runner.js";
import { superviseFixture, type FixtureScenario } from "../backend-supervisor.js";
import { backendFixture } from "./backend-fixture.js";

async function fixture(t: TestContext) {
  const imageContext = await Promise.all(Object.keys(backendImageDefinition.context).map(async path => ({ path,
    bytes: Buffer.from((await readFile(new URL(`../../../../../${path}`, import.meta.url), "utf8")).replaceAll("\r\n", "\n")) })));
  const { host, input } = await backendFixture(t, { imageContext, harness: syntheticBackendHarness });
  const plan = prepareBackend(host.review);
  const image = { backend: host.review, profile: plan.kind, suiteHash: plan.suiteHash, policyDigest: plan.policyDigest,
    preparationPolicy: backendImageDefinition.policy, platform: backendImageDefinition.platform,
    baseImageDigest: `sha256:${sha256("offline runner base")}`, buildDefinitionDigest: backendBuildDigest };
  return { host, input, image };
}

async function scope(t: TestContext) {
  const { host, input, image } = await fixture(t);
  const prepared = await prepareBackendEvidence(host, input, image, syntheticBackendReview);
  const run = prepared.openRun(sha256(t.name));
  const identity = run.candidate;
  function supervise(operation: "compilation" | "regression", scenario: FixtureScenario,
                     signal = new AbortController().signal, timeout = prepared.manifest.timeoutMs) {
    return superviseFixture(operation, scenario, identity, performance.now(), timeout, signal);
  }
  return { identity, supervise, files: prepared.manifest.files };
}

function closed(child: ChildProcess) {
  assert.ok(child.pid && (child.exitCode !== null || child.signalCode !== null));
  assert.ok(child.stdio.slice(1).every(pipe => pipe?.destroyed));
}

for (const scenario of ["pass", "compiler-error", "fail"] as const) {
  test(`staged synthetic pair: ${scenario} is independently attributed but never genuine`, async t => {
    const { host, input, image } = await fixture(t);
    const spawn = t.mock.method(childProcess, "spawn");
    const result = await rehearseBackend(host, input, image, scenario);
    assert.equal(result.verified || result.executionAuthorized || result.repairAuthorized, false);
    assert.equal(result.outcome, scenario === "pass" ? "would-pass" : "rejected", JSON.stringify(result));
    assert.ok("candidate" in result && result.candidate && result.baseline);
    const { baseline, candidate } = result;
    assert.equal(baseline.identity.phase, "baseline");
    assert.equal(candidate.identity.phase, "candidate");
    assert.equal(baseline.identity.runId, candidate.identity.runId);
    assert.notEqual(baseline.identity.sourceDigest, candidate.identity.sourceDigest);
    assert.notEqual(baseline.identity.treeDigest, candidate.identity.treeDigest);
    assert.notEqual(baseline.identity.compilerInputs, candidate.identity.compilerInputs);
    assert.equal(baseline.compilation.diagnosticCount, 0);
    assert.equal(baseline.regression.counts.passed, backendTests.length + 1);
    assert.equal(candidate.compilation.diagnosticCount, scenario === "compiler-error" ? 1 : 0);
    assert.equal(candidate.regression.counts.failed, scenario === "fail" ? 1 : 0);
    assert.equal(candidate.regression.counts.failedContainers, scenario === "fail" ? 3 : 0);
    if (result.outcome === "rejected") assert.equal(result.reason, "REGRESSION");
    assert.doesNotMatch(JSON.stringify(result), /private|guardian-stage-|runner-child|fixture\.ts/);
    assert.equal(spawn.mock.callCount(), 4);
    for (const call of spawn.mock.calls) {
      assert.equal(call.arguments[0], process.execPath);
      assert.match(String(call.arguments[1]), /runner-child\.ts,(compilation|regression)$/);
      closed(call.result!);
    }
  });
}

test("approval refusal and pre-cancellation cannot start a worker", async t => {
  const { host, input, image } = await fixture(t);
  const spawn = t.mock.method(childProcess, "spawn");
  const denied = { ...host, revision: { ...host.revision, async approve() { return undefined; } } };
  assert.equal((await rehearseBackend(denied, input, image)).outcome, "incomplete");
  const cancelled = await rehearseBackend(host, input, image, "pass", AbortSignal.abort());
  assert.ok(cancelled.outcome === "incomplete" && cancelled.reason === "CANCELLED");
  assert.equal(spawn.mock.callCount(), 0);
});

test("native summary includes parent tests; reviewed counts include leaves only and exclude file envelopes", async t => {
  const { identity, supervise, files } = await scope(t);
  for (const scenario of ["pass", "fail", "hook", "file-hook", "skip", "todo", "cancel-test", "missing-entry"] as const) {
    const result = await supervise("regression", scenario);
    assert.ok("report" in result, JSON.stringify(result));
    const framework = collectFramework(identity, files, result.report);
    if (scenario === "missing-entry") {
      assert.equal(framework, "TEST_COUNT_CHANGED");
      continue;
    }
    assert.notEqual(typeof framework, "string", scenario);
    if (typeof framework === "string") assert.fail(framework);
    assert.deepEqual(framework.files.map(file => file.path), backendTests);
    assert.equal(framework.files[0].events.length, 10);
    assert.equal(framework.files[0].status, ["pass", "skip", "todo"].includes(scenario) ? "passed" : "failed");
    const counts = framework.summary;
    assert.equal(counts.total, backendTests.length + 1);
    assert.equal(counts.containers, 3);
    assert.equal(counts.failed, scenario === "fail" ? 1 : 0);
    assert.equal(counts.failedContainers, scenario === "hook" ? 2 : ["fail", "cancel-test"].includes(scenario) ? 3 : 0);
    assert.equal(counts.skipped, scenario === "skip" ? 1 : 0);
    assert.equal(counts.todo, scenario === "todo" ? 1 : 0);
    assert.equal(counts.cancelled, scenario === "cancel-test" ? 1 : 0);
  }
});

test("duplicate, truncated, contradictory and misattributed native events are not evidence", async t => {
  const { identity, supervise, files } = await scope(t);
  const result = await supervise("regression", "pass");
  assert.ok("report" in result);
  const { data } = result.report;
  const summary = data.at(-1);
  for (const invalid of [data.slice(0, -1), [...data, summary], [data[0], ...data], [null],
    [...data.slice(0, -1), ["summary", { passed: backendTests.length }]],
    [["start", 1, 0, "src/other.test.ts"], ...data.slice(1)],
    [data[0], ["start", 2, 1, "wrong"], ...data.slice(2)],
    [data[0], data[1], data[3], data[2], ...data.slice(4)]]) {
    assert.equal(typeof collectFramework(identity, files, { data: invalid, exitCode: 0 }), "string");
  }
  assert.equal(collectFramework(identity, files, { data, exitCode: 1 }), "INVALID_RESULTS");
});

test("compiler completion requires consistent exits and unique diagnostic fingerprints", async t => {
  const { identity } = await scope(t);
  const diagnostic = sha256("diagnostic");
  for (const report of [{ exitCode: 1, data: [] }, { exitCode: 0, data: [diagnostic] }, { exitCode: 2, data: ["private"] },
    { exitCode: 2, data: [diagnostic, diagnostic] }, { exitCode: 3, data: [diagnostic] }]) {
    assert.equal(compilationResult(identity, report), "INVALID_RESULTS");
  }
});

test("raw output, malformed completion, wrong identity, overflow and abnormal exits fail closed", async t => {
  const { supervise } = await scope(t);
  const spawn = t.mock.method(childProcess, "spawn");
  for (const [scenario, problem] of [
    ["exit", "INFRASTRUCTURE_FAILURE"], ["missing", "INCOMPLETE"], ["partial", "INCOMPLETE"],
    ["duplicate", "INVALID_RESULTS"], ["oversize", "INVALID_RESULTS"], ["noisy", "INVALID_RESULTS"],
    ["malformed", "INVALID_RESULTS"], ["wrong-identity", "IDENTITY_MISMATCH"], ["runner-error", "INFRASTRUCTURE_FAILURE"],
    ["contradiction", "INFRASTRUCTURE_FAILURE"]
  ] as const) {
    const operation = ["duplicate", "wrong-identity", "contradiction", "runner-error"].includes(scenario) ? "regression" : "compilation";
    const result = await supervise(operation, scenario);
    assert.ok("problem" in result, scenario);
    assert.equal(result.problem, problem, scenario);
    assert.doesNotMatch(JSON.stringify(result), /private|runner-child|passed/);
    closed(spawn.mock.calls.at(-1)!.result!);
  }
});

test("supervisor observes unexpected termination, abort and deadline, then drains children and removes listeners", async t => {
  const { supervise } = await scope(t);
  const spawn = t.mock.method(childProcess, "spawn");
  const before = await supervise("compilation", "pass", AbortSignal.abort());
  assert.ok("problem" in before && before.problem === "CANCELLED");
  assert.equal(spawn.mock.callCount(), 0);
  for (const action of ["abort", "kill", "timeout"]) {
    const controller = new AbortController();
    const pending = supervise("compilation", "hang", controller.signal, action === "timeout" ? 250 : 10_000);
    const child = spawn.mock.calls.at(-1)!.result!;
    await once(child, "spawn");
    if (action === "abort") controller.abort("private cancellation");
    if (action === "kill") child.kill("SIGKILL");
    const result = await pending;
    assert.ok("problem" in result);
    assert.equal(result.problem, action === "abort" ? "CANCELLED" : action === "timeout" ? "TIMEOUT" : "INFRASTRUCTURE_FAILURE");
    assert.equal(result.observation.cancelled, action === "abort");
    assert.equal(result.observation.timedOut, action === "timeout");
    assert.equal(result.observation.termination, "signal");
    assert.equal(result.observation.signal, "SIGKILL");
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    closed(child);
  }
});

test("launch failure is infrastructure failure, not a TypeScript diagnostic", async t => {
  const { supervise } = await scope(t);
  t.mock.method(childProcess, "spawn", () => { throw new Error("private launch detail"); });
  const result = await supervise("compilation", "pass");
  assert.ok("problem" in result && result.problem === "INFRASTRUCTURE_FAILURE");
  assert.equal(result.observation.termination, "lost");
  assert.equal(result.observation.exitCode, null);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});
