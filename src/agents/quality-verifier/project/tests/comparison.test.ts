import assert from "node:assert/strict";
import test from "node:test";
import type { ExecutionResult, Problem } from "../evidence.js";
import { runMockComparison } from "../executor.js";
import { completed, fixture, ids } from "./fixtures.js";

test("clean phases in different test order yield only mock evidence, never a workflow success", async () => {
  const { target, policy } = fixture();
  const result = await runMockComparison(target, policy, async request => {
    const reply = completed(request);
    if (request.phase === "candidate") reply.regression.tests.reverse();
    return reply;
  });
  assert.equal(result.kind, "mock-project-comparison/v1");
  assert.equal(result.verified, false);
  assert.equal(result.outcome, "would-pass");
  assert.equal("checks" in result, false);
  assert.deepEqual(result.candidate?.counts, { total: 2, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(result.baseline?.regression, result.candidate?.regression);
  assert.equal(result.baseline?.compilation.exitCode, 0);
  assert.equal(result.binding.patchRef, target.patchRef);
  assert.equal(result.binding.environmentDigest, policy.environmentDigest);
});

test("inventory, result IDs and diagnostic digests retain canonical hexadecimal order", async () => {
  const { target, policy } = fixture();
  const expected = ["10".padEnd(64, "f"), "2".padEnd(64, "a"), "9".repeat(64), "a".repeat(64)];
  const testIds = [...expected].reverse();
  const result = await runMockComparison(target, { ...policy, testIds }, async request => ({
    ...completed(request),
    compilation: { exitCode: 2, diagnostics: testIds },
    regression: { exitCode: 0, tests: testIds.map(id => ({ id, status: "passed" as const })) }
  }));
  assert.equal(result.outcome, "rejected");
  assert.equal(result.reason, "BASELINE_FAILURE");
  assert.deepEqual(result.baseline?.regression.tests.map(test => test.id), expected);
  assert.deepEqual(result.candidate?.compilation.diagnostics, expected);
});

for (const [before, after, expected] of [
  [undefined, "first", "REGRESSION"], ["first", "second", "REGRESSION"],
  ["first", "first", "BASELINE_FAILURE"], ["first", undefined, "BASELINE_IMPROVED"],
  [undefined, "compiler", "REGRESSION"], ["compiler", "compiler", "BASELINE_FAILURE"],
  ["compiler", undefined, "BASELINE_IMPROVED"], ["compiler", "different diagnostic", "REGRESSION"]
] as const) {
  test(`clean-pair policy rejects ${before ?? "clean"} → ${after ?? "clean"} as ${expected}`, async () => {
    const { target, policy } = fixture();
    const result = await runMockComparison(target, policy, async request =>
      completed(request, request.phase === "baseline" ? before : after));
    assert.equal(result.outcome, "rejected");
    assert.equal(result.reason, expected);
    assert.equal(result.verified, false);
    assert.equal(result.candidate?.counts.failed, after === "first" || after === "second" ? 1 : 0);
  });
}

type Reply = ReturnType<typeof completed>;
const invalid: [string, (reply: Reply) => unknown, Problem][] = [
  ["missing receipt", () => undefined, "INCOMPLETE"],
  ["missing compilation", r => ({ ...r, compilation: undefined }), "INCOMPLETE"],
  ["missing regression", r => ({ ...r, regression: {} }), "INCOMPLETE"],
  ["empty results", r => ({ ...r, regression: { exitCode: 0, tests: [] } }), "TEST_COUNT_CHANGED"],
  ["extra results", r => ({ ...r, regression: { exitCode: 0, tests: [...r.regression.tests, ...r.regression.tests] } }), "TEST_COUNT_CHANGED"],
  ["duplicate test", r => ({ ...r, regression: { exitCode: 0, tests: Array(2).fill(r.regression.tests[0]) } }), "TEST_INVENTORY_CHANGED"],
  ["replaced test", r => { r.regression.tests[0].id = "a".repeat(64); return r; }, "TEST_INVENTORY_CHANGED"],
  ["skipped test", r => ({ ...r, regression: { exitCode: 0,
    tests: [r.regression.tests[0], { id: ids[1], status: "skipped" }] } }), "SKIPPED_TESTS"],
  ["unknown test status", r => ({ ...r, regression: { exitCode: 0,
    tests: [r.regression.tests[0], { id: ids[1], status: "todo" }] } }), "INVALID_RESULTS"],
  ["failed test with exit zero", r => { r.regression.tests[0].status = "failed"; return r; }, "INVALID_RESULTS"],
  ["nonzero with passing tests", r => { r.regression.exitCode = 1; return r; }, "INVALID_RESULTS"],
  ["unexplained compiler exit", r => { r.compilation.exitCode = 2; return r; }, "INVALID_RESULTS"],
  ["diagnostic with exit zero", r => { r.compilation.diagnostics.push(ids[0]); return r; }, "INVALID_RESULTS"],
  ["raw diagnostics", r => ({ ...r, compilation: { exitCode: 1, diagnostics: ["private-output"] } }), "INVALID_RESULTS"],
  ["extra diagnostics field", r => ({ ...r, stderr: "private-output" }), "INVALID_RESULTS"],
  ["fake production flag", r => ({ ...r, verified: true }), "INVALID_RESULTS"],
  ["malformed date", r => ({ ...r, startedAt: "2026-02-30T00:00:00.000Z" }), "INVALID_RESULTS"],
  ["reversed time", r => ({ ...r, endedAt: "2025-01-01T00:00:00.000Z" }), "INVALID_RESULTS"],
  ["overlapping phases", r => ({ ...r, startedAt: "2025-01-01T00:00:00.000Z" }), "INVALID_RESULTS"],
  ["over budget", r => ({ ...r, endedAt: "2026-01-01T00:00:06.000Z" }), "TIMEOUT"]
];
for (const [name, change, expected] of invalid) {
  test(`fail closed on ${name}`, async () => {
    const { target, policy } = fixture();
    const result = await runMockComparison(target, policy, async request => {
      const reply = completed(request);
      return request.phase === "baseline" ? reply : change(reply) as ExecutionResult;
    });
    assert.equal(result.outcome, "incomplete");
    assert.equal(result.reason, expected);
    assert.doesNotMatch(JSON.stringify(result), /private-output/);
  });
}

test("matching but unapproved inventories cannot pass, even if the candidate would repeat the omission", async () => {
  const { target, policy } = fixture();
  const calls: string[] = [];
  const result = await runMockComparison(target, policy, async request => {
    calls.push(request.phase);
    const reply = completed(request);
    reply.regression.tests.pop();
    return reply;
  });
  assert.equal(result.outcome, "incomplete");
  assert.equal(result.reason, "TEST_COUNT_CHANGED");
  assert.deepEqual(calls, ["baseline"]);
});
