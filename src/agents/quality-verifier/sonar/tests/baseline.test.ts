import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import { backendSources, repairTarget } from "../../project/backend-inventory.js";
import { prepareBackend } from "../../project/backend-profile.js";
import { createBaselineProvider } from "../../project/backend-staging.js";
import { baselineFixture, original, reviewFor, sources } from "../../project/tests/backend-fixture.js";
import { createSourceManifest } from "../../shared/manifest.js";
import type { BaselineSourceView } from "../handoff.js";
import type { SupervisedHandoffHost } from "../baseline.js";
import type { BaselineAuthority, BaselinePermission } from "../authorization.js";
import { claimBaseline, provisionBaselineClaims, type BaselineClaimStore } from "../claims.js";
import { createAuthorizedBaselineObserver, createBaselineObserver, prepareBaseline, type BaselineReview, type MockBaselineHost,
  type MockBaselineStage } from "../baseline.js";
import { verificationDestination } from "../scanner.js";
import { Clock, pins } from "./simulation.js";

// Independent fixture: no candidate, PatchStore, repair grant, project execution or credential.
interface Scenario { operationId?: string; taskId?: string; windowMs?: number }
function setup(buildMarker = true, backendText?: string, baseCommit = "a".repeat(40), scenario: Scenario = {}) {
  const start = Date.parse("2026-01-01T00:00:00.000Z");
  const clock = new Clock(start);
  const filePath = "src/agents/task-planner/policy.ts";
  const text = "// synthetic baseline\nconst n = parseInt('8', 10);\n";
  const files = backendText === undefined ?
    [{ path: filePath, bytes: Buffer.from(text) }, { path: "src/types.ts", bytes: Buffer.from("export {};\n") }] : sources(backendText);
  const manifest = backendText === undefined ? createSourceManifest(files.map(f => f.path), files) :
    prepareBackend(reviewFor(baseCommit, backendText)).expected;
  const destination = verificationDestination(pins, manifest.inventoryDigest);
  const review: BaselineReview = { operationId: scenario.operationId ?? "baseline-1", repository: "shadow0378/codeguardian-ai",
    baseCommit, manifest, destination, buildMarker, notBefore: start, expiresAt: start + (scenario.windowMs ?? 60_000),
    target: { filePath, rule: "typescript:S7773", line: 2, occurrenceDigest: sha256("fixture occurrence") } };
  const request = prepareBaseline(review, pins)!;
  const approval = { kind: "mock-baseline-approval/v1", scope: request.scope, requestDigest: request.requestDigest } as const;
  const { operationDigest, buildString } = request;
  const taskId = scenario.taskId ?? "baseline-task";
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

// The consumer tests use a controllable owner double; the integration cases below replace only that owner.
const lf = original.replaceAll("\r\n", "\n");
function handoff(text = lf, baseCommit?: string, scenario?: Scenario) {
  const fixture = setup(true, text, baseCommit, scenario);
  const { review, approval, clock, entries, events, metadata } = fixture;
  const lease = new AbortController();
  const view: BaselineSourceView = {
    identity: { kind: "immutable-git-baseline/v1", requestDigest: approval.requestDigest,
      repository: review.repository, baseCommit: review.baseCommit, manifestDigest: review.manifest.digest },
    async readAll() { events.push("measure"); return entries; }
  };
  const host: SupervisedHandoffHost = {
    mode: "simulated-baseline-handoff/v1", pins, transport: fixture.host.transport,
    supervisor: {
      mode: "simulated-scanner-supervisor/v1",
      async prepare({ executionDigest }) { return { executionDigest, scannerDigest: pins.scannerDigest }; },
      async stopAndReap({ executionDigest }) {
        return { executionDigest, reaped: true, taskId: metadata.taskId, observation: {
          startedAtMs: 0, endedAtMs: 0, termination: "exit", exitCode: 0, signal: null, timedOut: false, cancelled: false
        } };
      },
      async cleanup({ executionDigest }) { return { executionDigest, disposed: true }; }
    },
    async withBaseline(identity, visit) {
      events.push("acquire");
      try {
        assert.equal(identity.requestDigest, approval.requestDigest);
        await visit(view, lease.signal);
      } finally {
        events.push("release");
        lease.abort();
      }
      return "disposed";
    },
    scanner: {
      scannerDigest: pins.scannerDigest,
      async simulate(spec, correlation, read) {
        events.push("scan-double");
        assert.equal(spec.cwd, "/isolated/baseline/source");
        assert.deepEqual(correlation, { operationDigest: metadata.operationDigest, inputDigest: metadata.inputDigest });
        assert.deepEqual(read().map(row => row.path), backendSources);
        return { exitCode: 0, metadata };
      }
    }
  };
  const observe = createBaselineObserver(clock, host);
  const run = (signal?: AbortSignal) => observe(review, approval, signal);
  return { ...fixture, view, lease, host, observe, run };
}

async function claimStore(t: TestContext) {
  const parent = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "guardian-claims-")));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  return provisionBaselineClaims(parent);
}

// A test-only issuer configured from its own review, never from the request passed to observe().
function issuer(store: BaselineClaimStore, review: BaselineReview): BaselineAuthority {
  const { operationId, repository, baseCommit, requestDigest, manifestDigest, notBefore, expiresAt, destination } = prepareBaseline(review, pins)!;
  const { organization, project, context, scannerDigest, configurationDigest, scopeDigest } = destination;
  return { store, async verify(permission, challenge) {
    return { kind: "offline-baseline-permission/v1", purpose: "observe-baseline-once", permission, challenge,
      operationId, repository, baseCommit, requestDigest, manifestDigest, notBefore, expiresAt, organization, project,
      branch: context.id, scannerDigest, configurationDigest, scopeDigest,
      ...(permission === "disclose-source" ? { paths: [...backendSources] } : {}) };
  } };
}

test("four independent decisions admit the project provider once; reopening cannot repeat a completed observation", async t => {
  const store = await claimStore(t);
  const { git, owner } = await baselineFixture(t, { before: lf });
  const { clock, host, review, approval, events } = handoff(lf, git.commit.id);
  host.withBaseline = createBaselineProvider(owner(approval.requestDigest));
  const authority = issuer(store, review);
  const verify = t.mock.fn(authority.verify);
  const result = await createAuthorizedBaselineObserver(clock, host, { store, verify })(review);
  assert.equal(result.state, "target-observed");
  assert.equal(result.verified || result.externalConfirmation || result.candidateAnalyzed || result.repairVerified, false);
  assert.deepEqual(verify.mock.calls.map(call => call.arguments[0]), ["acquire-source", "disclose-source", "execute-scanner", "read-evidence"]);
  assert.equal(new Set(verify.mock.calls.map(call => call.arguments[1])).size, 4);
  const reopened = createAuthorizedBaselineObserver(clock, host, issuer(structuredClone(store), review));
  assert.equal((await reopened(review)).state, "replayed");
  assert.deepEqual(events, ["head", "scan-double", "poll", "capture"]);
  assert.throws(() => provisionBaselineClaims(store.parent));
});

test("no missing permission, stale challenge, unsigned approval or foreign execution can reach preflight", async t => {
  const store = await claimStore(t);
  const { clock, host, review, events, approval } = handoff();
  const { verify } = issuer(store, review);
  const reject = async (check: BaselineAuthority["verify"]) => {
    const observe = createAuthorizedBaselineObserver(clock, host, { store, verify: check });
    assert.equal((await observe(review)).state, "unauthorized");
  };
  for (const missing of ["acquire-source", "disclose-source", "execute-scanner", "read-evidence"]) {
    await reject(async (...args) => args[0] === missing ? undefined : verify(...args));
  }
  await reject(async () => approval as unknown as BaselinePermission);
  await reject(async () => { throw new Error("private issuer failure"); });
  for (const change of [{ kind: "candidate" }, { purpose: "repair" }, { permission: "acquire-source" }, { challenge: "old" },
    { operationId: "foreign" }, { repository: "other/repo" }, { baseCommit: "b".repeat(40) }, { manifestDigest: sha256("other") },
    { requestDigest: sha256("different request") }, { scopeDigest: sha256("scope") }, { configurationDigest: sha256("settings") },
    { scannerDigest: sha256("scanner") }, { project: "shadow0378_codeguardian-ai" }, { branch: "develop" },
    { organization: "other" }, { expiresAt: review.notBefore }, { notBefore: review.notBefore - 1 }, { approved: true }]) {
    await reject(async (...args) => Object.assign({}, await verify(...args), change) as BaselinePermission);
  }
  clock.advance(review.expiresAt);
  assert.equal((await createAuthorizedBaselineObserver(clock, host, { store, verify })(review)).state, "expired");
  assert.deepEqual(events, []);
});

test("disclosure requires the exact reviewed projection, not a directory, metadata, support or scanner overrides", async t => {
  const store = await claimStore(t);
  const { clock, host, review, events } = handoff();
  const { verify } = issuer(store, review);
  for (const change of [{ paths: backendSources.slice(1) }, { paths: [...backendSources].reverse() }, { cwd: "." },
    { credentials: true }, { stage: "private" }, { properties: {} }, ...[".env", "credentials.json", "tsconfig.json",
      "tests/fixture.ts", "src/unreviewed.ts", "sonar-project.properties"].map(path => ({ paths: [...backendSources, path] }))]) {
    const observe = createAuthorizedBaselineObserver(clock, host, { store, async verify(...args) {
      const decision = await verify(...args);
      return args[0] === "disclose-source" ? Object.assign({}, decision, change) as BaselinePermission : decision;
    } });
    assert.equal((await observe(review)).state, "unauthorized");
  }
  assert.deepEqual(events, []);
  const target = host.scanner.simulate;
  const fixture = handoff();
  fixture.host.scanner.simulate = target;
  fixture.entries[0].bytes[0]++;
  const result = await createAuthorizedBaselineObserver(clock, fixture.host, issuer(store, review))(review);
  assert.equal(result.state, "source-rejected");
  assert.deepEqual(events, []);
  assert.deepEqual(fixture.events, ["head", "acquire", "measure", "release"]);
});

for (const scenario of ["clean", "denied", "changed during capture", "cleanup failure", "cancelled"]) {
  test(`project-owned immutable baseline through the offline observer: ${scenario}`, async t => {
    const { git, owner } = await baselineFixture(t, { before: lf });
    const { host, run, approval, events } = handoff(lf, git.commit.id);
    host.withBaseline = createBaselineProvider(owner(scenario === "denied" ? sha256("different request") : approval.requestDigest));
    const create = t.mock.method(fs, "mkdtemp");
    const root = async () => String(await create.mock.calls[0].result);
    const stop = new AbortController();
    const capture = host.transport.capture;
    host.transport.capture = async (...args) => {
      const result = await capture(...args);
      if (scenario === "changed during capture") await fs.unlink(join(await root(), repairTarget));
      if (scenario === "cleanup failure") await fs.writeFile(join(await root(), "unowned"), "keep");
      if (scenario === "cancelled") stop.abort();
      return result;
    };
    const result = await run(stop.signal);
    assert.equal(result.verified || result.externalConfirmation || result.repairVerified || result.candidateAnalyzed, false);
    assert.deepEqual(events, scenario === "denied" ? ["head"] : ["head", "scan-double", "poll", "capture"]);
    if (scenario === "clean") {
      assert.equal(result.state, "target-observed");
      assert.equal(result.requestDigest, approval.requestDigest);
      assert.ok(result.evidenceDigest);
    } else {
      assert.equal(result.state, scenario === "denied" ? "source-rejected" :
        scenario === "cancelled" ? "cancelled" : "cleanup-unconfirmed");
      assert.ok(!("evidenceDigest" in result || "issueKey" in result));
    }
    assert.equal(create.mock.callCount(), scenario === "denied" ? 0 : 1);
    if (scenario === "cleanup failure") {
      const extra = join(await root(), "unowned");
      assert.equal(await fs.readFile(extra, "utf8"), "keep");
      await fs.unlink(extra);
      await fs.rmdir(await root());
    }
    if (scenario !== "denied") await assert.rejects(fs.lstat(await root()), { code: "ENOENT" });
  });
}

test("two independent observers cannot both enter the destination, even with different execution IDs", async t => {
  const store = await claimStore(t);
  const { clock, host, review, events } = handoff();
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const head = host.transport.head;
  host.transport.head = async (...args) => {
    entered();
    await paused;
    return head(...args);
  };
  const first = createAuthorizedBaselineObserver(clock, host, issuer(store, review))(review);
  await ready;
  try {
    const other = handoff();
    for (const operationId of [review.operationId, "other"]) {
      const next = { ...review, operationId };
      const result = await createAuthorizedBaselineObserver(clock, other.host, issuer({ ...store }, next))(next);
      assert.equal(result.state, operationId === review.operationId ? "replayed" : "claim-unavailable");
    }
    assert.deepEqual(other.events, []);
  } finally {
    release();
  }
  assert.equal((await first).state, "target-observed");
  assert.equal(events.filter(event => event === "scan-double").length, 1);
});

test("interruption leaves a destination barrier; terminal ownership is single-use and cannot be transferred", async t => {
  const store = await claimStore(t);
  const { clock, host, review, events, approval } = handoff();
  const first = claimBaseline(store, review.operationId, approval.requestDigest)!;
  const reopened = structuredClone(store);
  assert.equal(claimBaseline(reopened, review.operationId, sha256("changed")), undefined);
  assert.equal(claimBaseline(reopened, "new-execution", approval.requestDigest), undefined);
  const next = { ...review, operationId: "new-execution" };
  assert.equal((await createAuthorizedBaselineObserver(clock, host, issuer(reopened, next))(next)).state, "claim-unavailable");
  assert.deepEqual(events, []);
  first.finish("failed");
  assert.throws(() => first.finish("complete"));
  const second = claimBaseline(store, next.operationId, sha256("next"))!;
  assert.throws(() => first.check());
  assert.throws(() => first.finish("failed"));
  second.check();
  second.finish("complete");
  assert.equal(claimBaseline(reopened, review.operationId, approval.requestDigest), undefined);
});

for (const problem of ["foreign store", "changed owner", "deleted history", "truncated", "missing"]) {
  test(`durable claim rejects ${problem} before touching the observer host`, async t => {
    const store = { ...await claimStore(t) };
    const file = join(store.parent, "sonar-baseline-claims", "claims.sqlite");
    const { clock, host, review, events } = handoff();
    claimBaseline(store, "previous", sha256("different"))!.finish("complete");
    if (problem === "foreign store") store.id = sha256("foreign");
    else if (problem === "missing") await fs.unlink(file);
    else if (problem === "truncated") await fs.truncate(file, 0);
    else {
      const db = new DatabaseSync(file);
      try {
        if (problem === "changed owner") db.prepare("UPDATE ledger SET owner = ?").run(sha256("impostor"));
        else db.exec("DELETE FROM ledger");
      } finally {
        db.close();
      }
    }
    assert.equal((await createAuthorizedBaselineObserver(clock, host, issuer(store, review))(review)).state, "claim-unavailable");
    assert.deepEqual(events, []);
  });
}

for (const phase of ["authorization", "source", "scanner", "cleanup", "claim mutation"]) {
  test(`cancellation or failure during ${phase} cannot publish or restore consumed authority`, async t => {
    const store = await claimStore(t);
    const { clock, host, review, events, view } = handoff();
    const cancel = new AbortController();
    const authority = issuer(store, review);
    const visit = host.withBaseline;
    if (phase === "authorization") authority.verify = async () => { cancel.abort(); return undefined; };
    if (phase === "source") view.readAll = async () => { cancel.abort(); return []; };
    if (phase === "scanner") host.scanner.simulate = async () => { cancel.abort(); throw new Error("interrupted"); };
    if (phase === "cleanup") host.withBaseline = async (...args) => { await visit(...args); throw new Error("unconfirmed"); };
    if (phase === "claim mutation") {
      const read = view.readAll;
      view.readAll = async signal => {
        const db = new DatabaseSync(join(store.parent, "sonar-baseline-claims", "claims.sqlite"));
        try { db.exec("DELETE FROM ledger"); } finally { db.close(); }
        return read(signal);
      };
    }
    const result = await createAuthorizedBaselineObserver(clock, host, authority)(review, cancel.signal);
    assert.equal(result.state, phase === "cleanup" ? "cleanup-unconfirmed" : phase === "claim mutation" ? "claim-unavailable" : "cancelled");
    assert.ok(!result.verified && !result.externalConfirmation && !("evidenceDigest" in result));
    if (phase === "authorization") {
      assert.deepEqual(events, []);
      return;
    }
    if (phase !== "cleanup") assert.ok(!events.includes("scan-double"));
    const fresh = handoff();
    const reopen = (next: BaselineReview) => createAuthorizedBaselineObserver(clock, fresh.host, issuer({ ...store }, next))(next);
    assert.equal((await reopen(review)).state, phase === "claim mutation" ? "claim-unavailable" : "replayed");
    if (phase === "scanner" || phase === "cleanup") {
      assert.equal((await reopen({ ...review, operationId: "another" })).state, "claim-unavailable");
    }
    assert.deepEqual(fresh.events, []);
  });
}

function supervised(store: BaselineClaimStore, scenario?: Scenario) {
  const fixture = handoff(lf, undefined, scenario);
  const { host, clock, review } = fixture;
  const observe = createAuthorizedBaselineObserver(clock, host, issuer(store, review));
  return { ...fixture, supervisor: host.supervisor, execute: (cancel?: AbortSignal) => observe(review, cancel) };
}

test("supervision binds the execution, revokes scanner access and confirms reaping and cleanup before evidence", async t => {
  const store = await claimStore(t);
  const { supervisor, events, execute, host, review, metadata } = supervised(store);
  const { prepare, stopAndReap, cleanup } = supervisor;
  let execution = "";
  let retained!: Parameters<typeof host.scanner.simulate>[2];
  let bytes!: Uint8Array;
  supervisor.prepare = async (input, signal) => {
    events.push("prepare");
    assert.ok(Object.isFrozen(input));
    assert.equal(input.baseCommit, review.baseCommit);
    assert.equal(input.manifestDigest, review.manifest.digest);
    assert.equal(input.operationDigest, metadata.operationDigest);
    assert.equal(input.inputDigest, metadata.inputDigest);
    assert.equal(input.budgetMs, 60_000);
    assert.doesNotMatch(JSON.stringify(input), /token|credentials|readAll|cwd|bytes|environment/i);
    execution = input.executionDigest;
    return prepare(input, signal);
  };
  const simulate = host.scanner.simulate;
  host.scanner.simulate = async (...args) => {
    retained = args[2];
    bytes = retained()[0].bytes;
    assert.equal(args[0].inheritEnvironment || args[0].shell || args[0].downloads, false);
    return simulate(...args);
  };
  supervisor.stopAndReap = async (...args) => {
    events.push("reap");
    assert.throws(() => retained());
    return stopAndReap(...args);
  };
  supervisor.cleanup = async (...args) => { events.push("cleanup"); return cleanup(...args); };
  const result = await execute();
  assert.equal(result.state, "target-observed");
  assert.equal(result.executionDigest, execution);
  assert.notEqual(execution, result.requestDigest);
  assert.ok(bytes.every(byte => byte === 0));
  assert.equal(result.verified || result.externalConfirmation || result.repairVerified || result.candidateAnalyzed, false);
  assert.doesNotMatch(JSON.stringify(result), /baseline-task|isolated-key|baseline-analysis|source|stdout|stderr/i);
  assert.deepEqual(events, ["head", "acquire", "measure", "prepare", "scan-double", "reap", "cleanup", "poll", "capture", "measure", "release"]);
  assert.equal((await execute()).state, "replayed");
});

test("missing supervision or pre-cancelled authority cannot open a source or consume a claim", async t => {
  const store = await claimStore(t);
  const { host, execute, events } = supervised(store);
  assert.equal((await execute(AbortSignal.abort())).state, "cancelled");
  Object.assign(host, { supervisor: undefined });
  assert.equal((await execute()).state, "disabled");
  assert.deepEqual(events, []);
  assert.equal((await supervised(store).execute()).state, "target-observed");
});

for (const phase of ["prepare", "run", "expiry", "cancel", "reap", "cleanup"]) {
  test(`supervisor bounds a stalled ${phase} and never publishes late evidence`, async t => {
    const store = await claimStore(t);
    const { supervisor, host, clock, review, events, execute } = supervised(store, { windowMs: phase === "expiry" ? 500 : 180_000 });
    const cancel = new AbortController();
    const signals: AbortSignal[] = [];
    function hang(signal: AbortSignal, ms: number): Promise<never> {
      signals.push(signal);
      if (phase === "cancel") cancel.abort("private cancellation");
      else clock.advance(clock.now() + ms);
      return new Promise(() => {});
    }
    if (phase === "prepare") {
      supervisor.prepare = (_, signal) => hang(signal, 120_000);
      supervisor.stopAndReap = async ({ executionDigest }) => ({ executionDigest, reaped: true, observation: null, taskId: null });
    }
    if (phase === "reap") supervisor.stopAndReap = (_, signal) => hang(signal, 2_000);
    if (phase === "cleanup") supervisor.cleanup = (_, signal) => hang(signal, 2_000);
    if (["run", "expiry", "cancel"].includes(phase)) {
      host.scanner.simulate = (_spec, _context, _read, signal) => hang(signal, phase === "expiry" ? 500 : 120_000);
    }
    const reap = t.mock.method(supervisor, "stopAndReap");
    const cleanup = t.mock.method(supervisor, "cleanup");
    const result = await execute(cancel.signal);
    const expected = { prepare: "scanner-timeout", run: "scanner-timeout", expiry: "expired", cancel: "cancelled",
      reap: "termination-unconfirmed", cleanup: "cleanup-unconfirmed" };
    assert.equal(result.state, expected[phase as keyof typeof expected]);
    assert.equal(signals.length, 1);
    assert.ok(signals[0].aborted);
    assert.equal(reap.mock.callCount(), 1);
    assert.equal(cleanup.mock.callCount(), phase === "reap" ? 0 : 1);
    assert.ok(!events.includes("poll") && !events.includes("capture"));
    assert.equal(events.at(-1), "release");
    assert.doesNotMatch(JSON.stringify(result), /private|evidenceDigest|taskId/);
    assert.equal((await supervised(store, { operationId: review.operationId }).execute()).state, "replayed");
  });
}

for (const [problem, expected] of [
  ["wrong scanner", "preparation-rejected"], ["old preparation", "preparation-rejected"],
  ["unexpected start", "termination-unconfirmed"], ["scanner substitution", "submission-uncertain"],
  ["impossible timing", "submission-uncertain"], ["contradictory exit", "termination-unconfirmed"],
  ["exception", "submission-uncertain"], ["exit", "submission-uncertain"], ["wrong task", "submission-uncertain"],
  ["lost", "termination-unconfirmed"], ["not reaped", "termination-unconfirmed"], ["foreign stop", "termination-unconfirmed"],
  ["not disposed", "cleanup-unconfirmed"], ["foreign cleanup", "cleanup-unconfirmed"], ["cleanup throws", "cleanup-unconfirmed"]
] as const) {
  test(`supervised ${problem} cannot reach polling or disclose private details`, async t => {
    const store = await claimStore(t);
    const { supervisor, host, events, execute } = supervised(store);
    const { prepare, stopAndReap, cleanup } = supervisor;
    const marker = "private-fixture-diagnostics";
    supervisor.prepare = async (...args) => {
      const ready = await prepare(...args);
      if (problem === "wrong scanner") ready.scannerDigest = sha256("other");
      if (problem === "old preparation" || problem === "unexpected start") ready.executionDigest = sha256("stale");
      if (problem === "scanner substitution") Object.assign(host.scanner, { scannerDigest: sha256("substitution") });
      return ready;
    };
    if (problem === "exception") host.scanner.simulate = async () => { throw new Error(marker); };
    supervisor.stopAndReap = async (...args) => {
      const receipt = await stopAndReap(...args);
      if (expected === "preparation-rejected") return { ...receipt, observation: null, taskId: null };
      if (problem === "impossible timing") receipt.observation!.endedAtMs = 1;
      if (problem === "contradictory exit") receipt.observation!.signal = "SIGTERM";
      if (problem === "exit") receipt.observation!.exitCode = 1;
      if (problem === "wrong task") receipt.taskId = marker;
      if (problem === "lost") receipt.observation!.termination = "lost";
      if (problem === "not reaped") receipt.reaped = false;
      if (problem === "foreign stop") receipt.executionDigest = sha256("other");
      return receipt;
    };
    supervisor.cleanup = async (...args) => {
      const receipt = await cleanup(...args);
      if (problem === "not disposed") receipt.disposed = false;
      if (problem === "foreign cleanup") receipt.executionDigest = sha256("foreign");
      if (problem === "cleanup throws") throw new Error(marker);
      return receipt;
    };
    const result = await execute();
    assert.equal(result.state, expected);
    assert.equal(events.includes("poll") || events.includes("capture"), false);
    assert.equal(events.at(-1), "release");
    assert.ok(!JSON.stringify(result).includes(marker));
    if (expected === "preparation-rejected" || problem === "unexpected start" || problem === "scanner substitution") {
      assert.ok(!events.includes("scan-double"));
    }
    if (expected !== "preparation-rejected") {
      const next = supervised(store, { operationId: "another" });
      assert.equal((await next.execute()).state, "claim-unavailable");
      assert.deepEqual(next.events, []);
    }
  });
}

for (const replay of ["task", "analysis"]) {
  test(`a fresh observer and execution cannot reuse a previous ${replay} identity`, async t => {
    const store = await claimStore(t);
    assert.equal((await supervised(store).execute()).state, "target-observed");
    const next = supervised({ ...store }, { operationId: "next", taskId: replay === "analysis" ? "new-task" : "baseline-task" });
    assert.equal((await next.execute()).state, "replayed");
    assert.equal(next.events.includes("poll"), replay === "analysis");
    assert.ok(!next.events.includes("capture"));
  });
}

test("supervised capture still requires the authorized revision, manifest, request binding and exact analysis", async t => {
  for (const change of [{ revision: "b".repeat(40) }, { treeDigest: sha256("unrelated") }, { bindingDigest: sha256("pair") },
    { analysisId: "other-analysis" }, { startedAt: "2025-12-31T23:00:00.000Z" }, { complete: false }, { verified: true }]) {
    const { analysis, events, execute } = supervised(await claimStore(t));
    Object.assign(analysis, change);
    const result = await execute();
    assert.ok(events.includes("capture"));
    assert.ok(["inconsistent-scope", "attribution-unavailable", "incomplete-evidence"].includes(result.state));
    assert.ok(!("evidenceDigest" in result) && !result.verified && !result.externalConfirmation);
  }
});

test("handoff preserves reviewed Git bytes, revokes the reader and releases only after capture and reread", async () => {
  for (const text of [lf, original]) {
    const { run, host, events, entries } = handoff(text);
    const simulate = host.scanner.simulate;
    let stale: Parameters<typeof simulate>[2] | undefined;
    let retained: Uint8Array | undefined;
    host.scanner.simulate = async (...args) => {
      stale = args[2];
      const files = stale();
      retained = files.find(file => file.path === repairTarget)!.bytes;
      assert.deepEqual(Buffer.from(retained), Buffer.from(text));
      for (const [i, file] of files.entries()) {
        assert.notEqual(file.bytes.buffer, entries[i].bytes.buffer);
        assert.deepEqual(file.bytes, new Uint8Array(entries[i].bytes));
      }
      return simulate(...args);
    };
    const result = await run();
    assert.equal(result.state, "target-observed");
    assert.equal(result.verified || result.externalConfirmation || result.repairVerified || result.candidateAnalyzed, false);
    assert.throws(() => stale!());
    assert.ok(retained!.every(byte => byte === 0));
    assert.deepEqual(Buffer.from(entries.find(row => row.path === repairTarget)!.bytes), Buffer.from(text));
    assert.equal((await run()).state, "replayed");
    assert.deepEqual(events, ["head", "acquire", "measure", "scan-double", "poll", "capture", "measure", "release"]);
  }
});

test("approval, dedicated project, reviewed scope and scanner pins must match before opening the owner", async () => {
  const { observe, review, approval, host, events, run } = handoff();
  assert.equal((await observe(review)).state, "unauthorized");
  assert.equal((await observe(review, { ...approval, requestDigest: sha256("other") })).state, "unauthorized");
  for (const project of ["shadow0378_codeguardian-ai", "unrelated"]) {
    const destination = { ...review.destination, project };
    assert.equal((await observe({ ...review, destination }, approval)).state, "invalid-request");
  }
  const subset = setup();
  assert.equal((await observe({ ...subset.review, operationId: "subset" }, { ...subset.approval,
    requestDigest: prepareBaseline({ ...subset.review, operationId: "subset" }, pins)!.requestDigest })).state, "source-rejected");
  Object.assign(host.scanner, { scannerDigest: sha256("unknown") });
  assert.equal((await run()).state, "source-rejected");
  assert.deepEqual(events, []);
});

test("handoff rejects stale identity, candidate exports, unreviewed configuration and fake confirmation", async () => {
  for (const change of [{ manifestDigest: sha256("complete backend tree") }, { requestDigest: sha256("previous lease") },
    { baseCommit: "b".repeat(40) }, { kind: "candidate" }, { repository: "other/repo" }, { externalConfirmation: true }]) {
    const { view, run, events } = handoff();
    Object.assign(view.identity, change);
    assert.equal((await run()).state, "source-rejected");
    assert.deepEqual(events, ["head", "acquire", "release"]);
  }
  for (const extra of [{ candidate: "not allowed" }, { cwd: "." }, { settings: {} }, { discard() {} }]) {
    const { view, run, events } = handoff();
    Object.assign(view, extra);
    assert.equal((await run()).state, "source-rejected");
    assert.equal(events.at(-1), "release");
  }
  const promoted = handoff();
  Object.assign(promoted.capture, { verified: true });
  assert.equal((await promoted.run()).state, "attribution-unavailable");
  assert.equal(promoted.events.at(-1), "release");
});

for (const problem of ["LF to CRLF", "CRLF to LF", "missing", "extra", "case", "hard link", "symlink", "modified"]) {
  test(`handoff refuses ${problem} without sending any bytes to the scanner double`, async () => {
    const { run, entries, events } = handoff(problem === "CRLF to LF" ? original : lf);
    const target = entries.find(file => file.path === repairTarget)!;
    if (problem === "LF to CRLF") Object.assign(target, { bytes: Buffer.from(original) });
    if (problem === "CRLF to LF") Object.assign(target, { bytes: Buffer.from(lf) });
    if (problem === "missing") entries.pop();
    if (problem === "extra") entries.push({ ...target, path: "tsconfig.json" });
    if (problem === "case") Object.assign(target, { path: repairTarget.toUpperCase() });
    if (problem === "hard link") Object.assign(target, { links: 2 });
    if (problem === "symlink") Object.assign(target, { kind: "symlink" });
    if (problem === "modified") target.bytes[0]++;
    assert.equal((await run()).state, "source-rejected");
    assert.deepEqual(events, ["head", "acquire", "measure", "release"]);
  });
}

test("the scanner copy and the owner view are independently remeasured, including changes during capture", async () => {
  for (const side of ["copy", "owner"]) {
    const { host, entries, run, events } = handoff();
    if (side === "copy") {
      const simulate = host.scanner.simulate;
      host.scanner.simulate = async (...args) => {
        args[2]()[0].bytes[0]++;
        return simulate(...args);
      };
    } else {
      const capture = host.transport.capture;
      host.transport.capture = async (...args) => {
        entries[0].bytes[0]++;
        return capture(...args);
      };
    }
    assert.equal((await run()).state, "source-rejected");
    assert.equal(events.includes("capture"), side === "owner");
    assert.deepEqual(events.slice(-2), ["measure", "release"]);
  }
});

test("cancellation interrupts a pending read or scanner double, revokes its access and awaits owner cleanup", async () => {
  for (const phase of ["read", "scanner"]) {
    const { host, view, run, events } = handoff();
    const stop = new AbortController();
    let lateRead: Parameters<typeof host.scanner.simulate>[2] | undefined;
    const hang = () => {
      stop.abort("private");
      return new Promise<never>(() => {});
    };
    if (phase === "read") view.readAll = hang;
    else host.scanner.simulate = async (_spec, _input, read) => {
      lateRead = read;
      return hang();
    };
    const result = await run(stop.signal);
    assert.equal(result.state, "cancelled");
    if (phase === "scanner") assert.throws(() => lateRead!());
    assert.equal(events.at(-1), "release");
    assert.ok(!events.includes("poll"));
  }
});

test("a failed scanner or partial initialization cannot strand a view or leak owner diagnostics", async () => {
  for (const failure of ["scanner", "initialization", "lease"]) {
    const { host, run, events, lease } = handoff();
    if (failure === "scanner") host.scanner.simulate = async () => { throw new Error("private"); };
    if (failure === "initialization") host.withBaseline = async () => {
      events.push("partial", "release");
      return "disposed";
    };
    if (failure === "lease") lease.abort();
    const result = await run();
    assert.equal(result.state, failure === "scanner" ? "submission-uncertain" : "source-rejected");
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.equal(events.filter(e => e === "release").length, 1);
    assert.ok(!events.includes("poll"));
  }
});

test("cancellation during owner cleanup cannot publish the buffered observation or release the claim early", async () => {
  const { host, run, events } = handoff();
  const owner = host.withBaseline;
  const cancel = new AbortController();
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  let finish!: () => void;
  const cleanup = new Promise<void>(resolve => { finish = resolve; });
  host.withBaseline = async (...args) => {
    const status = await owner(...args);
    release();
    await cleanup;
    return status;
  };
  const result = run(cancel.signal);
  await ready;
  cancel.abort();
  assert.equal((await run()).state, "replayed");
  finish();
  assert.equal((await result).state, "cancelled");
  assert.equal(events.filter(e => e === "release").length, 1);
});

test("cleanup failure vetoes otherwise complete evidence and blocks a fresh operation", async () => {
  const { host, run, review, approval, observe, events } = handoff();
  const owner = host.withBaseline;
  host.withBaseline = async (...args) => {
    await owner(...args);
    throw new Error("private staging root");
  };
  const result = await run();
  assert.equal(result.state, "cleanup-unconfirmed");
  assert.doesNotMatch(JSON.stringify(result), /private|issueKey|evidenceDigest/);
  const next = { ...review, operationId: "next" };
  const nextApproval = { ...approval, requestDigest: prepareBaseline(next, pins)!.requestDigest };
  assert.equal((await observe(next, nextApproval)).state, "cleanup-unconfirmed");
  assert.deepEqual(events.slice(-3), ["capture", "measure", "release"]);
});

test("duplicate, late and unawaited owner visits cannot submit a second time or publish a result", async () => {
  for (const behavior of ["duplicate", "unawaited"]) {
    const { host, view, run, events } = handoff();
    let retained: Parameters<typeof host.withBaseline>[1] | undefined;
    host.withBaseline = async (_identity, visit, signal) => {
      retained = visit;
      if (behavior === "duplicate") await visit(view, signal);
      void visit(view, signal);
      return "disposed";
    };
    assert.equal((await run()).state, behavior === "duplicate" ? "source-rejected" : "cleanup-unconfirmed");
    const count = events.length;
    await retained!(view, new AbortController().signal);
    assert.equal(events.length, count);
    assert.equal(events.filter(e => e === "scan-double").length, behavior === "duplicate" ? 1 : 0);
  }
});
