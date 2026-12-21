import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import type { MockAnalysis, MockAssessment, MockEvidence } from "../evidence.js";
import { evaluateMockSonar } from "../policy.js";
import { fixture } from "./fixtures.js";

function offline(result: MockAssessment) {
  assert.equal(result.kind, "mock-sonar-assessment/v1");
  assert.equal(result.verified, false);
  assert.equal(result.externalConfirmation, false);
  assert.equal(result.repositoryChange, "not-assessed");
  assert.equal("checks" in result, false);
}

test("clean synthetic pair reproduces a different project key and can only would-pass", () => {
  const { plan, pair } = fixture();
  const result = evaluateMockSonar(plan, pair);
  offline(result);
  assert.equal(result.outcome, "would-pass");
  assert.equal(result.target, "resolved");
  assert.equal(result.qualityGate, "passed");
  assert.equal(result.project, "would-pass");
  assert.deepEqual(result.newFindings, []);
  assert.match(result.evidenceDigest!, /^[a-f0-9]{64}$/);
  assert.notEqual(plan.original.key, pair.baseline.target.key);
});

test("a passing Quality Gate cannot resolve an open target", () => {
  const { plan, pair } = fixture();
  Object.assign(pair.candidate.target, { status: "open" });
  const result = evaluateMockSonar(plan, pair);
  offline(result);
  assert.equal(result.qualityGate, "passed");
  assert.equal(result.target, "present");
  assert.equal(result.outcome, "rejected");
  assert.equal(result.reason, "TARGET_PRESENT");
});

for (const [gate, outcome, reason] of [["failed", "rejected", "GATE_FAILED"], ["unknown", "unavailable", "GATE_UNKNOWN"]]) {
  test(`a resolved target does not imply a passing gate: ${gate}`, () => {
    const { plan, pair } = fixture();
    Object.assign(pair.candidate, { qualityGate: gate });
    const result = evaluateMockSonar(plan, pair);
    assert.equal(result.outcome, outcome);
    assert.equal(result.reason, reason);
    assert.equal(result.target, "resolved");
    assert.equal(result.project, "would-pass");
  });
}

test("new findings cannot be cancelled out by disappearing baseline findings; serialization is canonical", () => {
  const { plan, pair } = fixture();
  const expected = ["1".repeat(64), "a".repeat(64)];
  Object.assign(pair.candidate, { otherFindings: [...expected].reverse() });
  const before = JSON.stringify({ plan, pair });
  const result = evaluateMockSonar(plan, pair);
  assert.equal(JSON.stringify({ plan, pair }), before);
  assert.equal(result.outcome, "rejected");
  assert.equal(result.reason, "REGRESSION");
  assert.deepEqual(result.newFindings, expected);
  assert.equal(result.target, "resolved");
  const reversed = JSON.parse(before, (_, value) => {
    if (Array.isArray(value)) return value.reverse();
    return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse()) : value;
  });
  assert.equal(JSON.stringify(evaluateMockSonar(reversed.plan, reversed.pair)), JSON.stringify(result));
  Object.assign(pair.candidate, { otherFindings: [expected[0], sha256("another finding")] });
  assert.notEqual(evaluateMockSonar(plan, pair).evidenceDigest, result.evidenceDigest);
});

test("PR evidence requires the approved context kind and exact PR, not an ordinary gate summary", () => {
  const { plan, pair } = fixture({ kind: "pullRequest", id: "22" });
  assert.equal(evaluateMockSonar(plan, pair).outcome, "would-pass");
  for (const context of [{ kind: "pullRequest", id: "23" }, { kind: "branch", id: "22" }]) {
    Object.assign(pair.candidate.destination, { context });
    assert.equal(evaluateMockSonar(plan, pair).reason, "SCOPE_UNPROVEN");
  }
  assert.equal(evaluateMockSonar(plan, { qualityGate: "passed" } as unknown as MockEvidence).outcome, "unavailable");
});

test("round trips stay synthetic; neither extra flags nor replaying a verdict constitute evidence", () => {
  const { plan, pair } = fixture();
  const restored = JSON.parse(JSON.stringify(pair));
  const result = evaluateMockSonar(plan, restored);
  offline(result);
  assert.equal(result.outcome, "would-pass");
  const forged = JSON.parse(JSON.stringify({ ...result, verified: true, externalConfirmation: true }));
  for (const record of [forged, { ...pair, verified: true }, { ...pair, kind: "live" },
    { ...pair, candidate: { ...pair.candidate, externalConfirmation: true } },
    { ...pair, project: { ...pair.project, kind: "docker-execution/v1" } }]) {
    const denied = evaluateMockSonar(plan, record);
    offline(denied);
    assert.equal(denied.outcome, "unavailable");
  }
});

for (const status of ["suppressed", "accepted", "unknown"] as const) {
  test(`a ${status} disposition is not positive resolution`, () => {
    const { plan, pair } = fixture();
    const candidate: MockAnalysis = { ...pair.candidate, target: { ...pair.candidate.target, status } };
    const result = evaluateMockSonar(plan, { ...pair, candidate });
    assert.equal(result.reason, "RESOLUTION_UNPROVEN");
    assert.equal(result.target, "unknown");
  });
}
