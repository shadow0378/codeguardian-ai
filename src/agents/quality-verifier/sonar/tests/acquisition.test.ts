import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import { prepareMockAcquisition, type MockAcquisitionInput } from "../acquisition.js";
import type { MockAnalysis } from "../evidence.js";
import type { MockAcquisitionResult } from "../lifecycle.js";
import { simulation } from "./simulation.js";

const wrong = sha256("wrong");
function offline(result: MockAcquisitionResult) {
  assert.equal(result.kind, "mock-sonar-acquisition/v1");
  assert.equal(result.verified, false);
  assert.equal(result.externalConfirmation, false);
  assert.equal("checks" in result, false);
}

test("two independently measured synthetic exports can only produce an offline assessment", async () => {
  const { input, approval, request, run, calls } = simulation();
  assert.equal(request.source.baselineManifestDigest, input.baseline.manifest.digest);
  assert.equal(request.source.candidateManifestDigest, input.candidate.manifest.digest);
  assert.deepEqual(prepareMockAcquisition({ ...input, inventory: [...input.inventory].reverse() }), request);
  const result = await run(input, approval);
  offline(result);
  assert.equal(result.state, "evaluated");
  assert.equal(result.assessment.outcome, "would-pass");
  assert.equal(result.assessment.externalConfirmation, false);
  assert.equal(result.assessment.verified, false);
  assert.equal(result.requestDigest, request.digest);
  assert.deepEqual(calls.map(c => c.action), ["submit", "poll", "retrieve", "submit", "poll", "retrieve"]);
  assert.equal(new Set(calls.map(c => c.operationDigest)).size, 2);
  assert.doesNotMatch(JSON.stringify({ calls, result, request }), /synthetic\\n|parseInt\(|bytes|authorizationRef.*expiresAt/);
  const next = simulation();
  assert.deepEqual(await next.run(next.input, next.approval), result);
  assert.equal(prepareMockAcquisition(JSON.parse(JSON.stringify({ ...result, verified: true }))), undefined);
});

const changes: [string, (input: MockAcquisitionInput) => void][] = [
  ["baseline mutation", i => { i.baseline.files[0].bytes[0] = 65; }],
  ["candidate mutation", i => { i.candidate.files[1].bytes[0] = 65; }],
  ["candidate substitution", i => Object.assign(i, { candidate: i.baseline })],
  ["fabricated manifest", i => Object.assign(i.candidate, { manifest: { ...i.candidate.manifest, digest: wrong } })],
  ["missing files", i => Object.assign(i.baseline, { files: [] })],
  ["wrong inventory", i => Object.assign(i, { inventory: [i.plan.original.filePath] })],
  ["repository", i => Object.assign(i.binding, { repository: "other/repo" })],
  ["base revision", i => Object.assign(i.plan.target, { baseCommit: "3".repeat(40) })],
  ["patch", i => Object.assign(i.binding, { patchRef: `patch:sha256:${wrong}` })],
  ["run", i => Object.assign(i.binding, { workflowRunId: "other-run" })],
  ["task", i => Object.assign(i.binding, { taskId: "20000000-0000-8000-8000-000000000002" })],
  ["retry", i => Object.assign(i.binding, { retryCount: 2 })],
  ["policy", i => Object.assign(i.binding, { policyDigest: wrong })],
  ["project receipt", i => Object.assign(i.project, { outcome: "incomplete" })],
  ["file hash", i => Object.assign(i.plan, { candidateHash: wrong })],
  ["promotion field", i => Object.assign(i, { verified: true })]
];
for (const [name, change] of changes) {
  test(`no simulation dispatch with substituted ${name}`, async () => {
    const { input, approval, run, calls } = simulation();
    const copy = structuredClone(input);
    change(copy);
    assert.equal(prepareMockAcquisition(copy), undefined);
    const result = await run(copy, approval);
    assert.equal(result.state, "rejected");
    assert.equal(result.reason, "INVALID_REQUEST");
    assert.equal(calls.length, 0);
  });
}

test("a digest or prior approval cannot authorize a new destination, scope or original finding", async () => {
  const { input, approval, run, calls } = simulation();
  for (const change of [{ project: "different" }, { scopeDigest: wrong }, { configurationDigest: wrong },
    { scannerDigest: wrong }, { context: { kind: "branch" as const, id: "other" } }]) {
    const plan = { ...input.plan, destination: { ...input.plan.destination, ...change } };
    assert.equal((await run({ ...input, plan }, approval)).state, "rejected");
  }
  const plan = { ...input.plan, original: { ...input.plan.original, key: "other" } };
  assert.equal((await run({ ...input, plan }, approval)).state, "rejected");
  assert.equal(calls.length, 0);
});

const incompatible: [string, (a: MockAnalysis) => void][] = [
  ["project", a => Object.assign(a.destination, { project: "unrelated" })],
  ["branch", a => Object.assign(a.destination.context, { id: "main" })],
  ["task", a => Object.assign(a, { taskId: "another-task" })],
  ["completed analysis", a => Object.assign(a, { analysisId: "another-analysis" })],
  ["stale within the plan window", a => Object.assign(a, { startedAt: "2026-01-01T00:01:30.000Z" })],
  ["finished after observed completion", a => Object.assign(a, { completedAt: "2026-01-01T00:04:01.000Z" })],
  ["incomplete page", a => Object.assign(a, { otherFindingCount: 3 })],
  ["excluded target", a => Object.assign(a, { fileAnalyzed: false })],
  ["rule disabled", a => Object.assign(a, { ruleActive: false })],
  ["incomplete scope", a => Object.assign(a, { complete: false })],
  ["empty results without resolution", a => Object.assign(a, { target: undefined, otherFindingCount: 0, otherFindings: [] })],
  ["ordinary passing PR gate", a => Object.assign(a, { kind: "pr-gate", qualityGate: "passed" })],
  ["forged external confirmation", a => Object.assign(a, { externalConfirmation: true })]
];
for (const [name, mutate] of incompatible) {
  test(`submission and completion do not override incompatible evidence: ${name}`, async () => {
    const { input, approval, observations, run } = simulation();
    mutate(observations.candidate);
    const result = await run(input, approval);
    offline(result);
    assert.notEqual(result.state, "evaluated");
    assert.equal("assessment" in result, false);
  });
}
