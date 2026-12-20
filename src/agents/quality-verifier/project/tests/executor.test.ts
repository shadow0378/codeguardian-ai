import assert from "node:assert/strict";
import test from "node:test";
import { runMockComparison, type ProjectExecutor } from "../executor.js";
import { prepareComparison } from "../policy.js";
import { completed, fixture, ids } from "./fixtures.js";

test("the host fixes the profile and snapshots all policy and attempt inputs before dispatch", async () => {
  const { target, policy } = fixture();
  const original = structuredClone(target);
  const seen: string[] = [];
  const result = await runMockComparison(target, policy, async request => {
    assert.deepEqual(Object.keys(request).sort(), ["binding", "phase", "treeDigest"]);
    assert.deepEqual(request.binding.checks, { compilation: "backend-tsc-no-emit-v1", regression: "backend-node-test-v1" });
    assert.ok([request, request.binding, request.binding.checks].every(Object.isFrozen));
    seen.push(request.treeDigest);
    Object.assign(target, { candidateDigest: ids[0] });
    Object.assign(policy, { testIds: [], timeoutMs: 0 });
    return completed(request);
  });
  assert.equal(result.outcome, "would-pass");
  assert.deepEqual(seen, [original.baselineDigest, original.candidateDigest]);
});

test("policy identity covers test definitions, dependencies, budget and inventory, not discovery order", () => {
  const { target, policy } = fixture();
  const digest = prepareComparison(target, policy).binding.policyDigest;
  assert.equal(prepareComparison(target, { ...policy, testIds: [...ids].reverse() }).binding.policyDigest, digest);
  for (const change of [{ definitionsDigest: ids[0] }, { dependencyDigest: ids[0] }, { timeoutMs: 100 }, { testIds: [ids[0]] }]) {
    assert.notEqual(prepareComparison(target, { ...policy, ...change }).binding.policyDigest, digest);
  }
});

test("reject bad host inputs and command injection before either invocation", async () => {
  const { target, policy } = fixture();
  let calls = 0;
  const execute: ProjectExecutor = async request => { calls++; return completed(request); };
  for (const change of [{ command: "untrusted" }, { repository: "../bad" }, { baseCommit: "main" },
    { workflowRunId: "../../runs" }, { taskId: "not-a-valid-task-id" as const }, { retryCount: -1 }, { patchRef: "preview" },
    { baselineDigest: "" }, { candidateDigest: target.baselineDigest }]) {
    await assert.rejects(runMockComparison({ ...target, ...change }, policy, execute), /Invalid project verification identity/);
  }
  for (const change of [{ checks: { compilation: "untrusted" } }, { timeoutMs: 0 }, { timeoutMs: 60_001 },
    { environmentDigest: "latest" }, { definitionsDigest: "" }, { dependencyDigest: "" },
    { testIds: [] }, { testIds: [ids[0], ids[0]] }, { testIds: ["untrusted argument"] }]) {
    await assert.rejects(runMockComparison(target, { ...policy, ...change }, execute), /Invalid trusted project policy/);
  }
  assert.equal(calls, 0);
});

for (const field of ["repository", "baseCommit", "workflowRunId", "taskId", "retryCount", "patchRef", "baselineDigest",
  "candidateDigest", "policyDigest", "environmentDigest", "dependencyDigest", "definitionsDigest", "checks"]) {
  test(`reject substituted ${field} on an otherwise clean pair`, async () => {
    const { target, policy } = fixture();
    const result = await runMockComparison(target, policy, async request => {
      const reply = structuredClone(completed(request));
      if (request.phase === "candidate") Object.assign(reply.request.binding, { [field]: ids[0] });
      return reply;
    });
    assert.equal(result.outcome, "incomplete");
    assert.equal(result.reason, "IDENTITY_MISMATCH");
    assert.ok(result.baseline);
    assert.equal(result.candidate, undefined);
  });
}

test("neither phase can present the other tree or replay the other receipt", async () => {
  const { target, policy } = fixture();
  for (const phase of ["baseline", "candidate"] as const) {
    const result = await runMockComparison(target, policy, async request => {
      if (request.phase !== phase) return completed(request);
      return completed({ ...request, treeDigest: phase === "baseline" ? target.candidateDigest : target.baselineDigest });
    });
    assert.equal(result.outcome, "incomplete");
    assert.equal(result.reason, "IDENTITY_MISMATCH");
  }
  let first: ReturnType<typeof completed> | undefined;
  const replay = await runMockComparison(target, policy, async request => first ??= completed(request));
  assert.equal(replay.outcome, "incomplete");
  assert.equal(replay.reason, "IDENTITY_MISMATCH");
});

for (const status of ["TIMEOUT", "CANCELLED", "INFRASTRUCTURE_FAILURE", "INCOMPLETE"] as const) {
  test(`executor reports ${status} without a retry or a dependent invocation`, async () => {
    const { target, policy } = fixture();
    let calls = 0;
    const result = await runMockComparison(target, policy, async request => { calls++; return { request, status }; });
    assert.equal(result.outcome, "incomplete");
    assert.equal(result.reason, status);
    assert.equal(calls, 1);
  });
}

test("private adapter errors do not escape; retain only the validated baseline", async () => {
  const { target, policy } = fixture();
  const result = await runMockComparison(target, policy, async request => {
    if (request.phase === "candidate") throw new Error("private failure details");
    return completed(request);
  });
  assert.equal(result.outcome, "incomplete");
  assert.equal(result.reason, "INFRASTRUCTURE_FAILURE");
  assert.ok(result.baseline);
  assert.doesNotMatch(JSON.stringify(result), /private failure/);
});

test("cancellation before dispatch and during execution suppresses late success", async () => {
  const { target, policy } = fixture();
  const controller = new AbortController();
  let calls = 0;
  let observed!: AbortSignal;
  const execute: ProjectExecutor = async (request, signal) => {
    calls++;
    observed = signal;
    controller.abort("private reason");
    return completed(request);
  };
  for (const signal of [AbortSignal.abort(), controller.signal]) {
    const result = await runMockComparison(target, policy, execute, signal);
    assert.equal(result.outcome, "incomplete");
    assert.equal(result.reason, "CANCELLED");
    assert.equal(result.baseline, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private reason/);
  }
  assert.equal(calls, 1);
  assert.ok(observed.aborted);
  assert.notEqual(observed.reason, "private reason");
});

test("a hung executor is aborted at the deadline and cannot publish a late result", async () => {
  const { target, policy } = fixture();
  let release!: () => void;
  let observed!: AbortSignal;
  const result = await runMockComparison(target, { ...policy, timeoutMs: 50 }, (request, signal) => {
    observed = signal;
    return new Promise(resolve => { release = () => resolve(completed(request)); });
  });
  assert.equal(result.outcome, "incomplete");
  assert.equal(result.reason, "TIMEOUT");
  assert.ok(observed.aborted);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.baseline, undefined);
});
