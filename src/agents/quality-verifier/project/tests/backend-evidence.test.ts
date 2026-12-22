import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import { prepareBackendEvidence, type FrameworkEvidence, type NodeEvent, type OfflineFrames,
  type ProcessObservation, type RunnerEvidence, type SupervisorEvidence } from "../backend-evidence.js";
import { backendHarnessDigest, evidenceLimits, type ReviewedNode } from "../backend-execution.js";
import { backendBuildDigest, backendImageDefinition } from "../backend-image.js";
import { backendInventory, backendTests } from "../backend-inventory.js";
import { prepareBackend } from "../backend-profile.js";
import { withBackendStaging } from "../backend-staging.js";
import { backendFixture } from "./backend-fixture.js";

const suite = sha256("suite");
const parent = sha256("test with t.test children");
const child = sha256("first child");
const sibling = sha256("second child");
const nested: ReviewedNode[] = [
  { id: suite, parent: null, kind: "suite" }, { id: parent, parent: suite, kind: "test" },
  { id: child, parent, kind: "test" }, { id: sibling, parent, kind: "test" }
];
const cases = backendTests.map((path, i) => ({ path, ids: i ? [sha256(path)] : nested.map(node => node.id) }));
const nodes: ReviewedNode[] = [...nested, ...cases.slice(1).map(row => ({ id: row.ids[0], parent: null, kind: "test" as const }))];
const harness = { imageDigest: sha256("fixture image"), compilerDigest: sha256("fixture binary"),
  runnerDigest: sha256("fixture runner"), reporterDigest: sha256("fixture reporter"), nodes };

async function fixture(t: TestContext, review = harness) {
  const imageContext = await Promise.all(Object.keys(backendImageDefinition.context).map(async path => ({ path,
    bytes: Buffer.from((await readFile(new URL(`../../../../../${path}`, import.meta.url), "utf8")).replaceAll("\r\n", "\n")) })));
  const { host, input } = await backendFixture(t, { imageContext, harness: { cases, harnessDigest: backendHarnessDigest(review) } });
  const plan = prepareBackend(host.review);
  const image = { backend: host.review, profile: plan.kind, suiteHash: plan.suiteHash, policyDigest: plan.policyDigest,
    preparationPolicy: backendImageDefinition.policy, platform: backendImageDefinition.platform,
    baseImageDigest: `sha256:${sha256("offline base")}`, buildDefinitionDigest: backendBuildDigest };
  return { host, input, image, prepare: (pins = review) => prepareBackendEvidence(host, input, image, pins) };
}

type Scope = Awaited<ReturnType<typeof prepareBackendEvidence>>;
function observations(scope: Scope, identity: RunnerEvidence["identity"]) {
  const start = identity.phase === "baseline" ? 0 : 20;
  const process = (startedAtMs: number): ProcessObservation => ({ startedAtMs, endedAtMs: startedAtMs + 10,
    termination: "exit", signal: null, exitCode: 0, timedOut: false, cancelled: false });
  const supervisor: SupervisorEvidence = { kind: "offline-supervisor/v1", identity,
    compilation: process(start), regression: process(start + 10) };
  const measurement = { sourceDigest: identity.sourceDigest, treeDigest: identity.treeDigest };
  const check = { started: true, completed: true, exitCode: 0 };
  const runner: RunnerEvidence = { kind: "offline-runner/v1", identity, before: measurement, after: { ...measurement },
    compilation: { ...check, compilerInputs: identity.compilerInputs, diagnostics: [] },
    regression: { ...check, manifestDigest: identity.manifestDigest }, complete: true, truncated: false };
  const files = scope.manifest.files.map(({ path, digest }, i) => {
    const group = i ? [nodes[i + nested.length - 1]] : nested;
    const events: NodeEvent[] = [...group.map(node => ({ type: "start" as const, ...node })),
      ...group.map(node => ({ type: "end" as const, id: node.id, status: "passed" as const })).reverse()];
    return { path, digest, started: true, completed: true, status: "passed" as const, events };
  });
  const total = files.length + 1;
  const framework: FrameworkEvidence = { kind: "offline-framework/v1", identity, files, complete: true, truncated: false,
    summary: { total, passed: total, failed: 0, containers: 2, failedContainers: 0, skipped: 0, cancelled: 0, todo: 0, incomplete: 0 } };
  return { supervisor, runner, framework };
}

type Reports = ReturnType<typeof observations>;
function encode({ runner, supervisor, framework }: Reports): OfflineFrames {
  return { runner: JSON.stringify(runner), supervisor: JSON.stringify(supervisor), framework: JSON.stringify(framework) };
}

function attempts(scope: Scope) {
  let nonce = 0;
  return (change: (candidate: Reports, baseline: Reports) => void, wire?: (frames: OfflineFrames) => unknown) => {
    const run = scope.openRun(sha256(`synthetic run ${nonce++}`));
    const before = observations(scope, run.baseline);
    const after = observations(scope, run.candidate);
    change(after, before);
    const frames = encode(after);
    return run.compare(encode(before), wire ? wire(frames) as OfflineFrames : frames);
  };
}

test("approved source and image preparation yield a deterministic explicit manifest, not a verification", async t => {
  const { prepare, host, input, image } = await fixture(t);
  const scope = await prepare();
  const { manifest } = scope;
  assert.deepEqual((await prepare({ ...harness, nodes: [...nodes].reverse() })).manifest, manifest);
  assert.deepEqual(manifest.compiler, backendInventory(input.run.baseCommit).compiler);
  assert.deepEqual(manifest.regression, ["node", "--import", "tsx", "--test", "--test-concurrency=2", ...backendTests]);
  assert.deepEqual(manifest.files.map(({ path }) => path), backendTests);
  assert.ok(Object.isFrozen(manifest.files[0].nodes[0]));
  assert.equal(manifest.requireSonar, true);
  const stage = await withBackendStaging(host, input, image, async () => {});
  const run = scope.openRun(sha256("offline challenge"));
  for (const phase of ["baseline", "candidate"] as const) {
    assert.equal(run[phase].treeDigest, stage[phase].digest);
    assert.equal(run[phase].sourceDigest, stage[phase].manifestDigest);
    assert.equal(run[phase].bindingDigest, stage.binding.digest);
    assert.equal(run[phase].preparationDigest, stage.preparationDigest);
  }
  assert.notEqual(run.baseline.compilerInputs, run.candidate.compilerInputs);
  const before = encode(observations(scope, run.baseline));
  const after = observations(scope, run.candidate);
  after.framework.files.reverse();
  const result = run.compare(before, encode(after));
  assert.equal(result.outcome, "would-pass");
  assert.deepEqual(result.candidate.compilation, { exitCode: 0, diagnosticCount: 0 });
  assert.deepEqual(result.candidate.regression.counts, after.framework.summary);
  assert.equal(result.candidate.regression.counts.total, nodes.length - 2);
  assert.equal(result.kind, "offline-backend-comparison/v1");
  assert.equal(result.verified || result.executionAuthorized || result.repairAuthorized, false);
  assert.throws(() => run.compare(before, encode(after)));
  assert.throws(() => scope.openRun(run.baseline.runId));
  assert.throws(() => scope.openRun("not a nonce"));
  const fresh = scope.openRun(sha256("fresh"));
  assert.equal(fresh.compare(before, encode(after)).outcome, "incomplete");
  assert.throws(() => fresh.compare(before, encode(after)));
});

test("even a fresh review cannot assign cyclic, cross-file or empty suite topology", async t => {
  for (const replacement of [{ ...nested[0], parent }, { ...nested[1], parent: nodes[4].id },
    { ...nested[2], kind: "suite" as const }, { ...nested[2], parent: sha256("missing") }]) {
    const changed = nodes.map(node => node.id === replacement.id ? replacement : node);
    const { prepare } = await fixture(t, { ...harness, nodes: changed });
    await assert.rejects(prepare(), /Invalid reviewed backend execution profile/);
  }
  assert.throws(() => backendHarnessDigest({ ...harness, nodes: [...nodes, nested[0]] }));
  assert.throws(() => backendHarnessDigest({ ...harness, nodes: Array(evidenceLimits.nodes + 1).fill(nested[0]) }));
});

test("approval pins the harness, topology and image; no override for discovered tests or missing authority", async t => {
  const { host, input, image, prepare } = await fixture(t);
  for (const change of [{ nodes: nodes.slice(1) }, { reporterDigest: sha256("new reporter") },
    { imageDigest: sha256("different image") }, { compilerDigest: sha256("new compiler") },
    { nodes: nodes.map(node => ({ ...node, parent: null })) }, { regression: ["--test-only"] }]) {
    await assert.rejects(prepare({ ...harness, ...change }));
  }
  const revision = { ...host.revision, async approve() { return undefined; } };
  await assert.rejects(prepareBackendEvidence({ ...host, revision }, input, image, harness));
});

function compilerFailure({ runner, supervisor }: Reports) {
  runner.compilation.exitCode = supervisor.compilation.exitCode = 2;
  runner.compilation.diagnostics.push(sha256("synthetic diagnostic"));
}

function failed({ framework, supervisor, runner }: Reports, ids: string[]) {
  const file = framework.files[0];
  file.status = "failed";
  for (const event of file.events) {
    if (event.type !== "end" || !ids.includes(event.id)) continue;
    event.status = "failed";
    if (event.id === suite || event.id === parent) framework.summary.failedContainers++;
    else {
      framework.summary.failed++;
      framework.summary.passed--;
    }
  }
  runner.regression.exitCode = supervisor.regression.exitCode = 1;
}

test("compiler diagnostics, leaf failures, container failures and file hooks each veto the clean pair", async t => {
  const compare = attempts(await (await fixture(t)).prepare());
  for (const fail of [compilerFailure, ...[[child, parent, suite], [parent, suite], [suite], []].map(ids =>
    (records: Reports) => failed(records, ids))]) {
    const regression = compare(fail);
    assert.equal(regression.outcome, "rejected");
    assert.equal(regression.reason, "REGRESSION");
    if (fail === compilerFailure) assert.deepEqual(regression.candidate.compilation, { exitCode: 2, diagnosticCount: 1 });
    else assert.equal(regression.candidate.regression.failedFiles, 1);
    const improved = compare((_, before) => fail(before));
    assert.equal(improved.outcome, "rejected");
    assert.equal(improved.reason, "BASELINE_IMPROVED");
    const existing = compare((after, before) => { fail(before); fail(after); });
    assert.equal(existing.outcome, "rejected");
    assert.equal(existing.reason, "BASELINE_FAILURE");
  }
  const mismatch = compare((after, before) => { compilerFailure(before); failed(after, [suite]); });
  assert.equal(mismatch.outcome, "rejected");
  assert.equal(mismatch.reason, "REGRESSION");
  assert.equal(compare(after => failed(after, [child])).outcome, "incomplete");
  assert.equal(compare((_, before) => { before.framework.files.pop(); }).outcome, "incomplete");
});

test("zero exit cannot override independent process status, diagnostics, time or missing completion", async t => {
  const compare = attempts(await (await fixture(t)).prepare());
  for (const key of ["compilation", "regression"] as const) {
    for (const change of [{ started: false }, { completed: false }, { exitCode: 1 }, { exitCode: null }]) {
      assert.equal(compare(r => Object.assign(r.runner[key], change)).outcome, "incomplete");
    }
    for (const change of [{ exitCode: 1 }, { exitCode: null }, { signal: "SIGTERM" }, { termination: "lost" },
      { termination: "signal", signal: "SIGKILL", exitCode: null }, { timedOut: true }, { cancelled: true },
      { startedAtMs: -1 }, { startedAtMs: 0 }, { endedAtMs: 60_001 }, { endedAtMs: 0 }]) {
      assert.equal(compare(r => Object.assign(r.supervisor[key], change)).outcome, "incomplete");
    }
    assert.equal(compare(r => { r.runner[key].exitCode = r.supervisor[key].exitCode = 1; }).outcome, "incomplete");
  }
  for (const diagnostics of [[sha256("zero exit")], ["private diagnostic"], [child, child],
    Array.from({ length: evidenceLimits.diagnostics + 1 }, (_, i) => sha256(String(i)))]) {
    const result = compare(r => {
      if (diagnostics.length !== 1 || diagnostics[0] === "private diagnostic") compilerFailure(r);
      r.runner.compilation.diagnostics = diagnostics;
    });
    assert.equal(result.outcome, "incomplete");
    assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
  }
});

test("independent identities and remeasurements reject cross-run, phase and input substitution", async t => {
  const compare = attempts(await (await fixture(t)).prepare());
  for (const key of ["compilerDigest", "configDigest", "compilerInputs", "toolingDigest", "reporterDigest", "runnerDigest",
    "dependencyDigest", "imageDigest", "manifestDigest", "preparationDigest", "definitionsDigest", "suiteHash", "policyDigest",
    "sourceDigest", "treeDigest", "revisionBinding", "bindingDigest", "runId", "phase", "requireSonar"]) {
    for (const channel of ["runner", "supervisor", "framework"] as const) {
      assert.equal(compare(r => { r[channel].identity = { ...r[channel].identity, [key]: sha256("substitute") }; }).outcome,
        "incomplete", `${channel}: ${key}`);
    }
  }
  for (const channel of ["runner", "supervisor", "framework"] as const) {
    assert.equal(compare((r, b) => Object.assign(r, { [channel]: b[channel] })).outcome, "incomplete");
  }
  for (const when of ["before", "after"] as const) {
    for (const key of ["treeDigest", "sourceDigest"] as const) {
      assert.equal(compare((r, b) => { r.runner[when] = { ...r.runner[when], [key]: b.runner[when][key] }; }).outcome, "incomplete");
    }
  }
  assert.equal(compare((r, b) => { r.runner.compilation.compilerInputs = b.runner.compilation.compilerInputs; }).outcome, "incomplete");
  assert.equal(compare(r => { r.runner.regression.manifestDigest = sha256("--test-only"); }).outcome, "incomplete");
});

test("every exact file and reviewed node must execute once; no selection, forged summaries or illegal nesting", async t => {
  const compare = attempts(await (await fixture(t)).prepare());
  const refuse = (change: (f: FrameworkEvidence) => void) => {
    assert.equal(compare(r => change(r.framework)).outcome, "incomplete");
  };
  refuse(f => { f.files = []; });
  refuse(f => { f.files.pop(); });
  refuse(f => { f.files.push(f.files[0]); });
  refuse(f => { f.files[1] = f.files[0]; });
  refuse(f => { f.files[1].path = f.files[0].path.toUpperCase(); });
  refuse(f => { f.files[0].path = f.files[0].path.toUpperCase(); });
  refuse(f => { f.files[0].path = "src/unreviewed.test.ts"; });
  refuse(f => { f.files[0].digest = sha256("replaced"); });
  refuse(f => { f.files[0].started = false; });
  refuse(f => { f.files[0].completed = false; });
  refuse(f => { f.files[0].events = []; });
  refuse(f => { f.files[0].events.pop(); });
  refuse(f => { f.files[0].events[5] = f.files[0].events[4]; });
  refuse(f => { f.files[0].events[3] = f.files[0].events[2]; });
  refuse(f => { f.files[0].events.reverse(); });
  for (const [a, b] of [[0, 1], [4, 6], [2, 5], [6, 7]]) {
    refuse(f => {
      const events = f.files[0].events;
      [events[a], events[b]] = [events[b], events[a]];
    });
  }
  for (const change of [{ parent: suite }, { parent: child }, { id: sibling }, { kind: "suite" }, { type: "unknown" },
    { id: nodes[4].id }, { stdout: "passed" }]) refuse(f => Object.assign(f.files[0].events[2], change));
  for (const status of ["skipped", "todo", "cancelled", "incomplete", "failed", "unknown", null]) {
    refuse(f => Object.assign(f.files[0].events[4], { status }));
    refuse(f => Object.assign(f.files[0].events[7], { status }));
    refuse(f => Object.assign(f.files[0], { status }));
  }
  for (const total of [0, -1, 0.5, "1", Number.MAX_SAFE_INTEGER, nodes.length]) refuse(f => Object.assign(f.summary, { total }));
  for (const key of ["passed", "containers", "failedContainers", "failed", "skipped", "todo", "incomplete", "cancelled"]) {
    refuse(f => Object.assign(f.summary, { [key]: 100_000 }));
  }
  refuse(f => Object.assign(f, { summary: { passed: nodes.length } }));
  refuse(f => Object.assign(f, { command: "--test-name-pattern=pass" }));
});

test("only bounded complete frames, never console output, malformed records or a caller's success verdict", async t => {
  const compare = attempts(await (await fixture(t)).prepare());
  const refuse = (change: (frames: OfflineFrames) => unknown) => {
    const result = compare(() => {}, change);
    assert.equal(result.outcome, "incomplete");
    assert.doesNotMatch(JSON.stringify(result), /private-output/);
  };
  refuse(() => undefined);
  refuse(f => ({ stdout: f.framework, stderr: "private-output" }));
  refuse(f => ({ ...f, verified: true }));
  let accessed = false;
  refuse(f => ({ ...f, get runner() { accessed = true; return f.runner; } }));
  assert.equal(accessed, false);
  for (const channel of ["runner", "framework", "supervisor"] as const) {
    for (const value of [null, "", "null", "[]", "{}", "[".repeat(5000) + "]".repeat(5000), "private-output",
      "x".repeat(evidenceLimits[`${channel}Bytes`] + 1)]) refuse(f => ({ ...f, [channel]: value }));
    refuse(f => ({ ...f, [channel]: f[channel].slice(0, -1) }));
    refuse(f => ({ ...f, [channel]: f[channel].replace("{", '{"kind":"fake",') }));
    for (const change of [{ stdout: "private-output" }, { verified: true }, { complete: false }, { truncated: true }]) {
      assert.equal(compare(r => Object.assign(r[channel], change)).outcome, "incomplete");
    }
  }
  assert.equal(compare(r => { r.framework.files[0].events = Array(20_001).fill(null); }).outcome, "incomplete");
  assert.equal(compare(r => Object.assign(r.runner, { regression: undefined })).outcome, "incomplete");
  assert.equal(compare(r => Object.assign(r.runner, { compilation: undefined })).outcome, "incomplete");
});
