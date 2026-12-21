import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import type { MockEvidence, Unavailable } from "../evidence.js";
import { evaluateMockSonar } from "../policy.js";
import { fixture } from "./fixtures.js";

const wrong = sha256("substitution");
const cases: [string, (pair: MockEvidence) => unknown, Unavailable][] = [
  ["missing project receipt", p => Object.assign(p, { project: null }), "PROJECT_EVIDENCE"],
  ["unbound project reference", p => Object.assign(p.project, { evidenceDigest: wrong }), "PROJECT_EVIDENCE"],
  ["failed project tests", p => Object.assign(p.project, { outcome: "rejected" }), "PROJECT_EVIDENCE"],
  ["incomplete comparison", p => Object.assign(p.project, { outcome: "incomplete" }), "PROJECT_EVIDENCE"],
  ["missing baseline", p => Object.assign(p, { baseline: undefined }), "INVALID_EVIDENCE"],
  ["missing baseline finding", p => Object.assign(p.baseline, { target: null }), "TARGET_MISMATCH"],
  ["already fixed baseline", p => Object.assign(p.baseline.target, { status: "fixed" }), "BASELINE_NOT_REPRODUCED"],
  ["baseline rule disabled", p => Object.assign(p.baseline, { ruleActive: false }), "SCOPE_UNPROVEN"],
  ["baseline revision", p => Object.assign(p.baseline, { revision: "f".repeat(40) }), "IDENTITY_MISMATCH"],
  ["baseline tree", p => Object.assign(p.baseline, { treeDigest: wrong }), "IDENTITY_MISMATCH"],
  ["candidate borrowing base SHA", p => Object.assign(p.candidate, { revision: p.baseline.revision }), "IDENTITY_MISMATCH"],
  ["candidate tree", p => Object.assign(p.candidate, { treeDigest: wrong }), "IDENTITY_MISMATCH"],
  ["candidate file", p => Object.assign(p.candidate, { fileHash: wrong }), "IDENTITY_MISMATCH"],
  ["other run receipt", p => Object.assign(p.candidate, { bindingDigest: wrong }), "IDENTITY_MISMATCH"],
  ["phase replay", p => Object.assign(p, { candidate: p.baseline }), "IDENTITY_MISMATCH"],
  ["same analysis", p => Object.assign(p.candidate, { analysisId: p.baseline.analysisId }), "IDENTITY_MISMATCH"],
  ["same task", p => Object.assign(p.candidate, { taskId: p.baseline.taskId }), "IDENTITY_MISMATCH"],
  ["original analysis replay", p => Object.assign(p.baseline, { analysisId: "original-analysis" }), "IDENTITY_MISMATCH"],
  ["no task ID", p => Object.assign(p.candidate, { taskId: "" }), "INVALID_EVIDENCE"],
  ["no analysis ID", p => Object.assign(p.candidate, { analysisId: null }), "INVALID_EVIDENCE"],
  ["oversized ID", p => Object.assign(p.candidate, { taskId: "x".repeat(201) }), "INVALID_EVIDENCE"],
  ["failed scanner", p => Object.assign(p.candidate, { scannerExitCode: 1 }), "ANALYSIS_INCOMPLETE"],
  ["failed task", p => Object.assign(p.candidate, { taskStatus: "failed" }), "ANALYSIS_INCOMPLETE"],
  ["cancelled task", p => Object.assign(p.candidate, { taskStatus: "cancelled" }), "ANALYSIS_INCOMPLETE"],
  ["pending task", p => Object.assign(p.candidate, { taskStatus: "pending" }), "ANALYSIS_INCOMPLETE"],
  ["partial scan", p => Object.assign(p.candidate, { complete: false }), "ANALYSIS_INCOMPLETE"],
  ["partial page", p => Object.assign(p.candidate, { otherFindingCount: 3 }), "ANALYSIS_INCOMPLETE"],
  ["duplicate findings", p => Object.assign(p.candidate, { otherFindings: [wrong, wrong] }), "ANALYSIS_INCOMPLETE"],
  ["oversized inventory", p => Object.assign(p.candidate, { otherFindings: Array(10_001) }), "ANALYSIS_INCOMPLETE"],
  ["sparse inventory", p => Object.assign(p.candidate, { otherFindings: Array(2) }), "ANALYSIS_INCOMPLETE"],
  ["wrong project", p => Object.assign(p.candidate.destination, { project: "other" }), "SCOPE_UNPROVEN"],
  ["wrong branch", p => Object.assign(p.candidate.destination.context, { id: "main" }), "SCOPE_UNPROVEN"],
  ["changed scope", p => Object.assign(p.candidate.destination, { scopeDigest: wrong }), "SCOPE_UNPROVEN"],
  ["changed profile", p => Object.assign(p.candidate.destination, { configurationDigest: wrong }), "SCOPE_UNPROVEN"],
  ["excluded component", p => Object.assign(p.candidate, { fileAnalyzed: false }), "SCOPE_UNPROVEN"],
  ["inactive rule", p => Object.assign(p.candidate, { ruleActive: false }), "SCOPE_UNPROVEN"],
  ["absent target", p => Object.assign(p.candidate, { target: undefined }), "TARGET_MISMATCH"],
  ["moved line", p => Object.assign(p.candidate.target, { line: 4 }), "TARGET_MISMATCH"],
  ["different key", p => Object.assign(p.candidate.target, { key: "replacement" }), "TARGET_MISMATCH"],
  ["different component", p => Object.assign(p.candidate.target, { filePath: "other.ts" }), "TARGET_MISMATCH"],
  ["different rule", p => Object.assign(p.candidate.target, { rule: "typescript:S1116" }), "TARGET_MISMATCH"],
  ["unrelated occurrence", p => Object.assign(p.candidate.target, { occurrenceDigest: wrong }), "TARGET_MISMATCH"],
  ["target counted as other", p => Object.assign(p.candidate,
    { otherFindings: [p.candidate.target.occurrenceDigest, wrong] }), "TARGET_MISMATCH"],
  ["stale analysis", p => Object.assign(p.baseline, { startedAt: "2025-12-31T23:59:59.000Z" }), "STALE_ANALYSIS"],
  ["future analysis", p => Object.assign(p.candidate, { completedAt: "2026-01-01T00:06:00.000Z" }), "STALE_ANALYSIS"],
  ["invalid date", p => Object.assign(p.candidate, { completedAt: "2026-02-30T00:00:00.000Z" }), "STALE_ANALYSIS"],
  ["overlapping phases", p => Object.assign(p.candidate, { startedAt: p.baseline.startedAt }), "STALE_ANALYSIS"],
  ["reversed time", p => Object.assign(p.candidate, { completedAt: p.baseline.completedAt }), "STALE_ANALYSIS"]
];

for (const [name, change, reason] of cases) {
  test(`synthetic comparison refuses ${name}`, () => {
    const { plan, pair } = fixture();
    change(pair);
    const result = evaluateMockSonar(plan, pair);
    assert.equal(result.outcome, "unavailable");
    assert.equal(result.reason, reason);
    assert.equal(result.verified, false);
    assert.equal(result.evidenceDigest, undefined);
  });
}

for (const [field, value] of Object.entries({ repository: "other/repo", baseCommit: "2".repeat(40),
  workflowRunId: "other-run", taskId: "20000000-0000-8000-8000-000000000002", retryCount: 1,
  patchRef: `patch:sha256:${wrong}`, baselineDigest: wrong, candidateDigest: wrong, environmentDigest: wrong, policyDigest: wrong })) {
  test(`project receipt cannot substitute ${field}`, () => {
    const { plan, pair } = fixture();
    const binding = { ...pair.project.binding, [field]: value };
    assert.equal(evaluateMockSonar(plan, { ...pair, project: { ...pair.project, binding } }).reason, "PROJECT_EVIDENCE");
  });
}

test("replaying another run's pair with a current project receipt still fails", () => {
  const { plan, pair } = fixture();
  const target = { ...plan.target, workflowRunId: "new-run" };
  const binding = { ...pair.project.binding, workflowRunId: target.workflowRunId };
  const current = { ...pair, project: { ...pair.project, binding } };
  assert.equal(evaluateMockSonar({ ...plan, target }, current).reason, "IDENTITY_MISMATCH");
});

test("invalid expectations cannot authorize matching invalid receipts", () => {
  const { plan, pair } = fixture();
  for (const change of [{ objective: "other" }, { original: { ...plan.original, filePath: "security/token.ts" } },
    { original: { ...plan.original, rule: "typescript:S1116" } }, { projectEvidenceDigest: "" },
    { candidateHash: plan.baselineHash }, { candidateRevision: plan.target.baseCommit }, { asOf: "2026-01-01T02:00:00.000Z" },
    { projectPolicy: { ...plan.projectPolicy, testIds: [] } }, { target: { ...plan.target, baseCommit: "b717cfa" } }]) {
    assert.equal(evaluateMockSonar(Object.assign({}, plan, change), pair).reason, "INVALID_PLAN");
  }
});

test("malformed input, unexpected fields and accessors cannot publish raw data", () => {
  const { plan, pair } = fixture();
  let called = false;
  const accessor = Object.defineProperty({ ...pair }, "candidate", { get() { called = true; return pair.candidate; } });
  for (const data of [undefined, null, [], {}, accessor, { ...pair, stderr: "private-output" }]) {
    const result = evaluateMockSonar(plan, data as MockEvidence);
    assert.equal(result.outcome, "unavailable");
    assert.doesNotMatch(JSON.stringify(result), /private-output/);
  }
  assert.equal(called, false);
});
