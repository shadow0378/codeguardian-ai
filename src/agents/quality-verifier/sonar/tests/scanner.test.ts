import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import { prepareScannerPair, verificationDestination } from "../scanner.js";
import { pins, scannerFixture } from "./simulation.js";

const other = sha256("different");

test("one immutable manual main template, distinct measured inputs, no branch, PR, revision or credential parameters", () => {
  const { input, pair } = scannerFixture();
  const { baseline, candidate } = pair;
  assert.deepEqual(baseline.profile.properties, { "sonar.host.url": "https://sonarcloud.io",
    "sonar.organization": "shadow0378", "sonar.projectKey": "shadow0378_codeguardian-ai-verification",
    "sonar.sources": ".", "sonar.sourceEncoding": "UTF-8" });
  assert.equal(baseline.profile.automatic, false);
  assert.equal(baseline.profile.subscription, "Free");
  assert.deepEqual(baseline.profile.context, { kind: "branch", id: "main" });
  assert.equal(candidate.profile, baseline.profile);
  assert.equal(candidate.destination, baseline.destination);
  assert.equal(baseline.revision, input.plan.target.baseCommit);
  assert.equal(candidate.revision, null);
  assert.notEqual(baseline.digest, candidate.digest);
  for (const phase of ["baseline", "candidate"] as const) {
    assert.equal(pair[phase].manifestDigest, input[phase].manifest.digest);
    assert.equal(pair[phase].sourceBindingDigest, input.binding.digest);
    assert.equal(pair[phase].fileHash, input[phase].manifest.files.find(f => f.path === input.binding.filePath)?.digest);
  }
  assert.ok([pair, baseline, candidate, baseline.destination, baseline.profile, baseline.profile.context,
    baseline.profile.properties].every(Object.isFrozen));
  assert.doesNotMatch(JSON.stringify(pair), /bytes|parseInt|authorizationRef|expiresAt|patchRef|verified":true/);
  const reordered = { ...input, inventory: [...input.inventory].reverse(),
    candidate: { ...input.candidate, files: [...input.candidate.files].reverse() } };
  assert.equal(JSON.stringify(prepareScannerPair(reordered, pins)), JSON.stringify(pair));
});

test("no fallback to production, alternative organization, non-main, PR, altered scope or injected settings", async () => {
  const { input, approval, run, calls } = scannerFixture();
  const { plan } = input;
  for (const change of [{ project: plan.original.project }, { project: "shadow0378_codeguardian-ai-verification-other" },
    { organization: "SHADOW0378" }, { context: { kind: "branch", id: "feature" } },
    { context: { kind: "pullRequest", id: "5" } }, { scopeDigest: other }, { scannerDigest: other },
    { configurationDigest: other }, { properties: {} }]) {
    const destination = Object.assign({}, plan.destination, change);
    const altered = { ...input, plan: { ...plan, destination } };
    assert.equal(prepareScannerPair(altered, pins), undefined);
    assert.equal((await run(altered, pins, approval)).state, "rejected");
  }
  for (const original of [{ ...plan.original, project: plan.destination.project }, { ...plan.original, organization: "other" }]) {
    assert.equal(prepareScannerPair({ ...input, plan: { ...plan, original } }, pins), undefined);
  }
  assert.equal(calls.length, 0);
});

test("malformed pins, scope substitution, changed bytes or unclean project receipts cannot prepare", () => {
  const { input } = scannerFixture();
  for (const invalid of [{ ...pins, settingsDigest: "latest" }, { ...pins, scannerDigest: "" }, { ...pins, argv: [] }]) {
    assert.throws(() => verificationDestination(invalid, other));
    assert.equal(prepareScannerPair(input, invalid), undefined);
  }
  assert.equal(prepareScannerPair(input, { ...pins, settingsDigest: other }), undefined);
  const destination = verificationDestination(pins, other);
  assert.equal(prepareScannerPair({ ...input, plan: { ...input.plan, destination } }, pins), undefined);
  assert.equal(prepareScannerPair({ ...input, project: { ...input.project, outcome: "incomplete" } }, pins), undefined);
  for (const phase of ["baseline", "candidate"] as const) {
    const copy = structuredClone(input);
    copy[phase].files[0].bytes[0] = 65;
    assert.equal(prepareScannerPair(copy, pins), undefined);
  }
});

test("main is exclusive across attempts; only complete baseline then candidate can yield a synthetic result", async () => {
  const { run, input, approval, calls } = scannerFixture();
  const second = scannerFixture("mock-run-2");
  const first = run(input, pins, approval);
  const busy = await run(second.input, pins, second.approval);
  assert.equal(busy.state, "rejected");
  assert.equal(busy.reason, "DUPLICATE");
  const result = await first;
  assert.equal(result.state, "evaluated");
  assert.equal(result.assessment.outcome, "would-pass");
  assert.equal(result.verified, false);
  assert.equal(result.externalConfirmation, false);
  assert.equal((await run(input, pins, approval)).state, "rejected");
  assert.deepEqual(calls.map(c => `${c.phase}:${c.action}`), ["baseline:submit", "baseline:poll", "baseline:retrieve",
    "candidate:submit", "candidate:poll", "candidate:retrieve"]);
});

test("preparation, expired approval and a prior configuration's approval cannot dispatch", async () => {
  const { input, approval, clock, calls, run } = scannerFixture();
  const changedPins = { ...pins, settingsDigest: other };
  const destination = verificationDestination(changedPins, input.baseline.manifest.inventoryDigest);
  const changed = { ...input, plan: { ...input.plan, destination } };
  assert.notEqual(prepareScannerPair(changed, changedPins)!.requestDigest, approval.requestDigest);
  assert.equal((await run(changed, changedPins, approval)).state, "rejected");
  assert.equal((await run(input, pins)).state, "rejected");
  assert.equal((await run(input, pins, { ...approval, expiresAt: clock.now() })).state, "rejected");
  assert.equal(calls.length, 0);
});

for (const change of [{ scannerTaskId: "unrelated" }, { inputDigest: other }, { headBeforeRead: "old" },
  { headAfterRead: "superseded" }, { issuesAnalysisId: "other" }, { gateAnalysisId: "latest" },
  { scope: "new-code" }, { targetMatches: 0 }, { targetMatches: 2 }, { previousAnalysisId: undefined },
  { capturedAt: "2026-01-01T00:00:00.000Z" }, { capturedAt: "2026-01-01T00:04:01.000Z" }, { verified: true }]) {
  test(`reject incompatible snapshot ${JSON.stringify(change)} in either phase`, async () => {
    for (const phase of ["baseline", "candidate"] as const) {
      const { input, approval, snapshots, calls, run } = scannerFixture();
      Object.assign(snapshots[phase], change);
      const result = await run(input, pins, approval);
      assert.equal(result.state, "evidence-unavailable");
      assert.equal("assessment" in result, false);
      if (phase === "baseline") assert.ok(calls.every(c => c.phase === "baseline"));
    }
  });
}

test("ambiguous or interrupted submissions block even a different attempt on the same main context", async () => {
  for (const interrupt of [false, true]) {
    const { input, approval, simulated, run } = scannerFixture();
    const next = scannerFixture("other-run");
    const stop = new AbortController();
    let submissions = 0;
    simulated.respond = async command => {
      submissions++;
      if (interrupt) stop.abort();
      return { operationDigest: command.operationDigest, status: "ambiguous" };
    };
    const result = await run(input, pins, approval, stop.signal);
    assert.equal(result.state, interrupt ? "cancelled" : "reconciliation-required");
    assert.equal((await run(next.input, pins, next.approval)).state, "reconciliation-required");
    assert.equal(submissions, 1);
  }
});

test("a missing snapshot, known old ID or intervening analysis breaks main continuity despite a green gate", async () => {
  for (const change of ["missing", "old", "intervening"]) {
    const { input, snapshots, approval, run } = scannerFixture();
    if (change === "missing") Object.assign(snapshots, { candidate: undefined });
    else if (change === "old") Object.assign(snapshots.baseline, { previousAnalysisId: snapshots.candidate.headAfterRead });
    else Object.assign(snapshots.candidate, { previousAnalysisId: "intervening-analysis" });
    assert.equal((await run(input, pins, approval)).state, "evidence-unavailable");
  }
});

test("C2B still requires an open baseline and unchanged source before candidate dispatch", async () => {
  for (const mutate of [true, false]) {
    const { input, approval, observations, calls, run, simulated } = scannerFixture();
    const respond = simulated.respond;
    simulated.respond = async (command, descriptor, signal) => {
      const reply = await respond(command, descriptor, signal);
      if (command.action === "retrieve") {
        if (mutate) input.candidate.files[0].bytes[0] = 65;
        else Object.assign(observations.baseline.target, { status: "fixed" });
      }
      return reply;
    };
    assert.notEqual((await run(input, pins, approval)).state, "evaluated");
    assert.ok(calls.every(c => c.phase === "baseline"));
  }
});

test("main snapshot alone cannot replace matching profile, completion, source, issue and resolution evidence", async () => {
  for (const change of [{ destination: { configurationDigest: other } }, { taskStatus: "pending" },
    { complete: false }, { ruleActive: false }, { treeDigest: other }, { revision: "1".repeat(40) },
    { target: { status: "accepted" } }, { target: { key: "other-issue" } }, { target: { status: "open" } }]) {
    const { input, approval, observations, run } = scannerFixture();
    const candidate = observations.candidate;
    if (change.destination) Object.assign(candidate.destination, change.destination);
    else if (change.target) Object.assign(candidate.target, change.target);
    else Object.assign(candidate, change);
    const result = await run(input, pins, approval);
    if (result.state === "evaluated") assert.notEqual(result.assessment.outcome, "would-pass");
    assert.equal(result.externalConfirmation, false);
  }
});
