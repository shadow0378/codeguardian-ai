import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import { createSourceManifest } from "../../shared/manifest.js";
import { createBaselineObserver, prepareBaseline, type BaselineReview, type MockBaselineHost,
  type MockBaselineStage } from "../baseline.js";
import { verificationDestination } from "../scanner.js";
import { Clock, pins } from "./simulation.js";

// Independent fixture: no candidate, PatchStore, repair grant, project execution or credential.
function setup(buildMarker = true) {
  const start = Date.parse("2026-01-01T00:00:00.000Z");
  const clock = new Clock(start);
  const filePath = "src/agents/task-planner/policy.ts";
  const text = "// synthetic baseline\nconst n = parseInt('8', 10);\n";
  const files = [{ path: filePath, bytes: Buffer.from(text) }, { path: "src/types.ts", bytes: Buffer.from("export {};\n") }];
  const manifest = createSourceManifest(files.map(f => f.path), files);
  const destination = verificationDestination(pins, manifest.inventoryDigest);
  const review: BaselineReview = { operationId: "baseline-1", repository: "shadow0378/codeguardian-ai",
    baseCommit: "a".repeat(40), manifest, destination, buildMarker, notBefore: start, expiresAt: start + 60_000,
    target: { filePath, rule: "typescript:S7773", line: 2, occurrenceDigest: sha256("fixture occurrence") } };
  const request = prepareBaseline(review, pins)!;
  const approval = { kind: "mock-baseline-approval/v1", scope: request.scope, requestDigest: request.requestDigest } as const;
  const { operationDigest, buildString } = request;
  const taskId = "baseline-task";
  const analysisId = "baseline-analysis";
  const completedAt = new Date(start + 1000).toISOString();
  const events: string[] = [];
  const entries = files.map(file => ({ ...file, kind: "file", links: 1 } as const));
  const metadata = { operationDigest, inputDigest: request.digest, organization: destination.organization,
    project: destination.project, taskId };
  const stage: MockBaselineStage = {
    provenance: { kind: "immutable-git-export/v1", repository: review.repository, baseCommit: review.baseCommit },
    scannerDigest: pins.scannerDigest,
    readAll() { events.push("read"); return entries; },
    async simulate(spec) {
      events.push("simulate");
      assert.equal(spec.cwd, "/isolated/baseline/source");
      assert.deepEqual(spec.args.filter(arg => arg.startsWith("-Dsonar.buildString=")),
        buildMarker ? [`-Dsonar.buildString=${operationDigest}`] : []);
      assert.ok(!spec.args.some(arg => /token|login|password|pullrequest|branch/i.test(arg)));
      return { exitCode: 0, metadata };
    },
    dispose() { events.push("dispose"); return "disposed"; }
  };
  const analysis = { kind: "mock-sonar-analysis/v1", phase: "baseline", bindingDigest: request.requestDigest,
    destination: structuredClone(destination), revision: review.baseCommit, treeDigest: manifest.digest,
    fileHash: request.fileHash, taskId, analysisId, startedAt: new Date(start).toISOString(), completedAt,
    scannerExitCode: 0, taskStatus: "success", fileAnalyzed: true, ruleActive: true, complete: true,
    qualityGate: "failed", target: { ...review.target, key: "isolated-key", status: "open" },
    otherFindingCount: 1, buildString } as const;
  const snapshot = { kind: "mock-main-snapshot/v1", inputDigest: request.digest, scannerTaskId: taskId,
    previousAnalysisId: "before", headBeforeRead: analysisId, headAfterRead: analysisId, issuesAnalysisId: analysisId,
    gateAnalysisId: analysisId, scope: "overall", targetMatches: 1, capturedAt: completedAt } as const;
  const pages = [{ index: 1, analysisId, findings: [sha256("other")] }];
  const capture = { status: "synthetic-capture/v1", operationDigest, snapshot, analysis, pageCount: 1, pages } as const;
  const host: MockBaselineHost = {
    mode: "simulated-baseline-only/v1", pins,
    open(input) { events.push("open"); assert.deepEqual(input, request); return stage; },
    transport: {
      async head() { events.push("head"); return { status: "ready", operationDigest, destination, analysisId: "before" }; },
      async poll(command) {
        events.push("poll");
        assert.deepEqual(command, { action: "poll", taskId, operationDigest, phase: "baseline" });
        clock.advance(start + 1000);
        return { destination, reply: { status: "completed", operationDigest, taskId, analysisId } };
      },
      async capture(command) {
        events.push("capture");
        assert.deepEqual(command, { action: "retrieve", taskId, analysisId, operationDigest, phase: "baseline" });
        return capture;
      }
    }
  };
  const observe = createBaselineObserver(clock, host);
  const run = (signal?: AbortSignal) => observe(review, approval, signal);
  return { review, approval, host, entries, stage, clock, observe, run, events, metadata, analysis, snapshot, capture, text };
}

test("one isolated observation, with or without a build marker, can reproduce an open issue despite a failed gate", async () => {
  for (const marker of [true, false]) {
    const { run, events, approval } = setup(marker);
    const first = run();
    assert.equal((await run()).state, "replayed");
    const result = await first;
    assert.equal(result.state, "target-observed");
    assert.equal(result.issueKey, "isolated-key");
    assert.equal(result.requestDigest, approval.requestDigest);
    assert.equal(result.qualityGate, "failed");
    assert.equal(result.verified || result.externalConfirmation || result.repairVerified || result.candidateAnalyzed, false);
    assert.doesNotMatch(JSON.stringify(result), /parseInt|sourceBinding|patchRef|would-pass|assessment/);
    assert.equal((await run()).state, "replayed");
    assert.deepEqual(events, ["head", "open", "read", "simulate", "read", "dispose", "poll", "capture"]);
  }
});

test("disabled by default; only an unexpired, matching baseline-only mock approval can access the host", async () => {
  const { observe, review, approval, events, clock } = setup();
  assert.equal((await createBaselineObserver(clock)(review, approval)).state, "disabled");
  assert.equal((await observe(review)).state, "unauthorized");
  for (const change of [{ requestDigest: sha256("other") }, { kind: "mock-sonar-approval/v1" }, { scope: "candidate" },
    { verified: true }]) assert.equal((await observe(review, Object.assign({}, approval, change))).state, "unauthorized");
  for (const change of [{ baseCommit: "b".repeat(40) }, { operationId: "another" }, { buildMarker: false },
    { expiresAt: review.expiresAt + 1 }, { target: { ...review.target, line: 7 } }]) {
    assert.equal((await observe({ ...review, ...change }, approval)).state, "unauthorized");
  }
  clock.advance(review.expiresAt);
  assert.equal((await observe(review, approval)).state, "expired");
  assert.deepEqual(events, []);
});

test("the approval covers the exact reviewed manifest and scanner settings, not just the file list", async () => {
  const { review, approval, observe, entries, events } = setup();
  const files = entries.map(({ path, bytes }) => ({ path, bytes: new Uint8Array(bytes) }));
  files[1].bytes[0]++;
  const manifest = createSourceManifest(files.map(file => file.path), files);
  assert.equal((await observe({ ...review, manifest }, approval)).state, "unauthorized");
  const changed = { ...pins, settingsDigest: sha256("other settings") };
  const destination = verificationDestination(changed, manifest.inventoryDigest);
  assert.notEqual(prepareBaseline({ ...review, destination }, changed)!.requestDigest, approval.requestDigest);
  assert.deepEqual(events, []);
});

test("reject protected and unrelated destinations, scope substitution, repair fields and checkout paths", async () => {
  const { observe, review, approval, events } = setup();
  for (const change of [{ organization: "other" }, { project: "shadow0378_codeguardian-ai" }, { project: "unknown" },
    { configurationDigest: sha256("alternate") }, { context: { kind: "branch" as const, id: "dev" } }]) {
    const destination = { ...review.destination, ...change };
    assert.equal((await observe({ ...review, destination }, approval)).state, "invalid-request");
  }
  for (const extra of [{ cwd: "." }, { patchRef: "unused" }, { candidate: review.manifest }, { verified: true }]) {
    assert.equal((await observe({ ...review, ...extra }, approval)).state, "invalid-request");
  }
  assert.deepEqual(events, []);
});

for (const problem of ["CRLF", "changed", "extra", "missing", "link", "checkout", "revision", "scanner"]) {
  test(`reject ${problem} before simulated submission`, async () => {
    const { stage, entries, events, text, run } = setup();
    if (problem === "CRLF") Object.assign(entries[0], { bytes: Buffer.from(text.replaceAll("\n", "\r\n")) });
    if (problem === "changed") entries[1].bytes[0]++;
    if (problem === "extra") entries.push({ ...entries[0], path: "src/extra.ts" });
    if (problem === "missing") entries.pop();
    if (problem === "link") Object.assign(entries[0], { links: 2 });
    if (problem === "checkout") Object.assign(stage.provenance, { kind: "working-directory" });
    if (problem === "revision") Object.assign(stage.provenance, { baseCommit: "b".repeat(40) });
    if (problem === "scanner") Object.assign(stage, { scannerDigest: sha256("other") });
    assert.equal((await run()).state, "source-rejected");
    assert.equal(events.includes("simulate"), false);
    assert.equal(events.at(-1), "dispose");
  });
}

test("a changed stage during submission cannot yield a trusted observation", async () => {
  const { entries, stage, metadata, run, events, review, observe, approval } = setup();
  stage.simulate = async () => { entries[0].bytes[0]++; return { exitCode: 0, metadata }; };
  assert.equal((await run()).state, "source-rejected");
  const next = { ...review, operationId: "new-attempt" };
  const nextApproval = { ...approval, requestDigest: prepareBaseline(next, pins)!.requestDigest };
  assert.equal((await observe(next, nextApproval)).state, "submission-uncertain");
  assert.equal(events.at(-1), "dispose");
});

test("bad metadata stops before polling and blocks another operation while acceptance is uncertain", async () => {
  for (const change of [{ operationDigest: sha256("replay") }, { inputDigest: sha256("wrong tree") },
    { organization: "wrong" }, { project: "shadow0378_codeguardian-ai" }, { taskId: "" }, { verified: true }]) {
    const { metadata, events, run, observe, review, approval } = setup();
    Object.assign(metadata, change);
    assert.equal((await run()).state, "submission-uncertain");
    const next = { ...review, operationId: "second" };
    assert.equal((await observe(next, { ...approval, requestDigest: prepareBaseline(next, pins)!.requestDigest })).state,
      "submission-uncertain");
    assert.equal(events.at(-1), "dispose");
  }
});

test("complete zero-match observation is absence, never a resolution, even with a passing gate", async () => {
  const { analysis, snapshot, run } = setup();
  Object.assign(analysis, { target: null, qualityGate: "passed" });
  Object.assign(snapshot, { targetMatches: 0 });
  const result = await run();
  assert.equal(result.state, "target-absent");
  assert.equal(result.issueKey, null);
  assert.equal(result.qualityGate, "passed");
  assert.equal(result.repairVerified || result.verified || result.externalConfirmation || result.candidateAnalyzed, false);
});

test("the marker cannot replace independent source, revision, scope, file or active-rule evidence", async () => {
  for (const change of [{ treeDigest: sha256("another") }, { fileHash: sha256("another") }, { revision: null },
    { fileAnalyzed: false }, { ruleActive: false }, { destination: { project: "other" } }]) {
    const { analysis, run } = setup();
    Object.assign(analysis, change);
    assert.equal((await run()).state, "inconsistent-scope");
  }
});

test("reject stale, unrelated, wrongly marked, candidate or promoted observations", async () => {
  for (const change of [{ buildString: null }, { buildString: "wrong" }, { taskId: "another" }, { analysisId: "other" },
    { bindingDigest: sha256("other") }, { startedAt: "2025-12-31T23:59:59.000Z" }, { phase: "candidate" },
    { verified: true }, { externalConfirmation: true }, { target: undefined }, { kind: "genuine" }]) {
    const { analysis, run } = setup();
    Object.assign(analysis, change);
    assert.equal((await run()).state, "attribution-unavailable");
  }
});

test("require an unchanged main snapshot and exactly one matching open occurrence for presence", async () => {
  for (const change of [{ scannerTaskId: "other" }, { previousAnalysisId: "intervening" }, { issuesAnalysisId: "old" },
    { headAfterRead: "new" }, { targetMatches: 0 }, { targetMatches: 2 }, { gateAnalysisId: "latest" }]) {
    const { snapshot, run } = setup();
    Object.assign(snapshot, change);
    assert.equal((await run()).state, "attribution-unavailable");
  }
  for (const change of [{ status: "fixed" }, { occurrenceDigest: sha256("other") }, { line: 20 }, { rule: "other" }]) {
    const { analysis, run } = setup();
    Object.assign(analysis.target, change);
    assert.equal((await run()).state, "attribution-unavailable");
  }
});

test("missing or incomplete pages cannot establish absence", async () => {
  for (const change of ["partial", "count", "pages", "contradiction"]) {
    const { analysis, capture, snapshot, run, review } = setup();
    Object.assign(analysis, { target: null, qualityGate: "passed" });
    Object.assign(snapshot, { targetMatches: 0 });
    if (change === "partial") Object.assign(analysis, { complete: false });
    if (change === "count") Object.assign(analysis, { otherFindingCount: 2 });
    if (change === "pages") Object.assign(capture, { pageCount: 2 });
    if (change === "contradiction") capture.pages[0].findings[0] = review.target.occurrenceDigest;
    assert.equal((await run()).state, "incomplete-evidence");
  }
});

test("unsupported preflight never opens a stage; unavailable attribution cannot produce absence", async () => {
  const before = setup();
  before.host.transport.head = async () => ({ status: "unsupported" });
  assert.equal((await before.run()).state, "unsupported-configuration");
  assert.deepEqual(before.events, []);
  const after = setup();
  after.host.transport.capture = async () => ({ status: "unavailable" });
  assert.equal((await after.run()).state, "attribution-unavailable");
});

test("failed, cancelled, unrelated, stale or unfinished compute tasks cannot advance to issue retrieval", async () => {
  for (const status of ["failed", "cancelled", "unrelated", "stale", "pending"] as const) {
    const { host, run, events } = setup();
    let polls = 0;
    host.transport.poll = async ({ operationDigest, taskId }, destination) => {
      polls++;
      if (status === "unrelated" || status === "stale") {
        return { destination, reply: { status: "completed", taskId: status === "unrelated" ? "other" : taskId,
          operationDigest, analysisId: status === "stale" ? "before" : "new" } };
      }
      return { destination, reply: { status, taskId, operationDigest } };
    };
    const result = await run();
    assert.equal(result.state, { failed: "analysis-failed", cancelled: "cancelled", unrelated: "attribution-unavailable",
      stale: "attribution-unavailable", pending: "incomplete-evidence" }[status]);
    assert.equal(polls, status === "pending" ? 5 : 1);
    assert.ok(!events.includes("capture"));
  }
});

test("interruption during launch always disposes the stage without leaking provider errors or retries", async () => {
  for (const problem of ["cancel", "expiry", "failure", "exit", "cleanup"]) {
    const { clock, review, stage, events, run } = setup();
    const stop = new AbortController();
    if (problem === "cleanup") stage.dispose = () => { events.push("dispose"); throw new Error("private"); };
    else stage.simulate = async () => {
      if (problem === "exit") return { exitCode: 1 };
      if (problem === "failure") throw new Error("private");
      if (problem === "cancel") stop.abort("private");
      else clock.advance(review.expiresAt);
      return new Promise<never>(() => {});
    };
    const result = await run(stop.signal);
    assert.equal(result.state, problem === "cancel" ? "cancelled" : problem === "expiry" ? "expired" : "submission-uncertain");
    assert.equal(events.at(-1), "dispose");
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});
