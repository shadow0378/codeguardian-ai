import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { canonicalDigest } from "../binding.js";
import { createControlledScanner, type OfflineScannerHost, type ScannerInvocation } from "../controlled.js";
import { pins, scannerFixture } from "./simulation.js";

function setup() {
  const fixture = scannerFixture();
  const { input, pair, approval, clock, observations, snapshots } = fixture;
  const marker = randomUUID();
  const grant = { kind: "mock-scanner-credential-grant/v1", requestDigest: pair.requestDigest } as const;
  const events: string[] = [];
  const specs: ScannerInvocation[] = [];
  const host: OfflineScannerHost = {
    mode: "simulated-scanner-only/v1", pins,
    open(spec, files, correlation) {
      const phase = spec.cwd === "/isolated/baseline/source" ? "baseline" : "candidate";
      events.push(`open:${phase}`);
      const entries = files.map(file => ({ ...file, kind: "file", links: 1 } as const));
      assert.deepEqual(files, input[phase].files.map(({ path, bytes }) => ({ path, bytes: new Uint8Array(bytes) })));
      assert.notEqual(entries[0].bytes.buffer, input[phase].files[0].bytes.buffer);
      return {
        scannerDigest: pins.scannerDigest,
        readAll: () => entries,
        async start(invocation, env) {
          assert.equal(spec, invocation);
          assert.deepEqual(env, { SONAR_TOKEN: marker });
          specs.push(invocation);
          events.push(`start:${phase}`);
          const { organization, project } = pair[phase].destination;
          const operationDigest = canonicalDigest({ requestDigest: pair.requestDigest, phase });
          assert.deepEqual(correlation, { operationDigest, inputDigest: pair[phase].digest });
          return { exitCode: 0, metadata: { ...correlation, organization, project, taskId: observations[phase].taskId } };
        },
        dispose() { events.push(`dispose:${phase}`); return "disposed"; }
      };
    },
    credentials: { async obtain(input) { events.push(`credential:${input.phase}`); return marker; } },
    transport: {
      async head({ phase, operationDigest }, destination) {
        events.push(`head:${phase}`);
        return { status: "ready", destination, operationDigest, analysisId: snapshots[phase].previousAnalysisId };
      },
      async poll({ phase, operationDigest, taskId }, destination) {
        events.push(`poll:${phase}`);
        const analysis = observations[phase];
        clock.advance(Date.parse(analysis.completedAt));
        return { destination, reply: { operationDigest, taskId, status: "completed", analysisId: analysis.analysisId } };
      },
      async capture({ phase, operationDigest, analysisId }) {
        events.push(`capture:${phase}`);
        const { otherFindings, ...analysis } = observations[phase];
        const pages = otherFindings.map((finding, i) => ({ index: i + 1, analysisId, findings: [finding] }));
        return { status: "synthetic-capture/v1", operationDigest, analysis, snapshot: snapshots[phase],
          pageCount: pages.length, pages };
      }
    }
  };
  const run = createControlledScanner(clock, host);
  const execute = (signal?: AbortSignal) => run(input, approval, grant, signal);
  return { ...fixture, grant, marker, host, events, specs, run, execute };
}

test("only two private, pinned, non-shell launches; baseline capture precedes candidate preflight", async () => {
  const { events, specs, execute, marker, pair } = setup();
  const first = execute();
  assert.equal((await execute()).state, "rejected");
  const result = await first;
  assert.equal(result.state, "evaluated");
  assert.equal(result.assessment.outcome, "would-pass");
  assert.equal(result.verified || result.externalConfirmation || result.assessment.verified || result.assessment.externalConfirmation, false);
  assert.equal((await execute()).state, "rejected");
  assert.deepEqual(events, ["baseline", "candidate"].flatMap(phase =>
    ["head", "open", "credential", "start", "dispose", "poll", "capture"].map(step => `${step}:${phase}`)));
  for (const [i, spec] of specs.entries()) {
    const phase = i === 0 ? "baseline" : "candidate";
    assert.ok(Object.isFrozen(spec) && Object.isFrozen(spec.args));
    assert.deepEqual(spec, { executable: "/opt/verification/bin/sonar-scanner", shell: false, downloads: false,
      args: Object.entries(pair[phase].profile.properties).map(([key, value]) => `-D${key}=${value}`),
      cwd: `/isolated/${phase}/source`, outputRoot: `/isolated/${phase}/output`, stdio: "ignore", inheritEnvironment: false });
  }
  assert.ok(!JSON.stringify({ result, specs, pair }).includes(marker));
});

test("no ambient host, execution grant alone, credential grant alone or mismatched grant can dispatch", async () => {
  const { clock, input, approval, grant, run, events } = setup();
  for (const result of [await createControlledScanner(clock)(input, approval, grant), await run(input, approval),
    await run(input, undefined, grant), await run(input, approval, { ...grant, requestDigest: "unrelated" }),
    await run(input, { ...approval, expiresAt: clock.now() }, grant)]) assert.equal(result.state, "rejected");
  assert.deepEqual(events, []);
});

test("wrong target, organization, properties, pins, scope or source identity never reach preflight", async () => {
  const { run, input, grant, approval, events } = setup();
  for (const change of [{ organization: "other" }, { project: input.plan.original.project }, { project: "other" },
    { args: ["-Dsonar.sources=.."] }, { scannerDigest: pins.settingsDigest }, { scopeDigest: pins.settingsDigest }]) {
    const plan = { ...input.plan, destination: { ...input.plan.destination, ...change } };
    assert.equal((await run({ ...input, plan }, approval, grant)).state, "rejected");
  }
  input.candidate.files[0].bytes[0]++;
  assert.equal((await run(input, approval, grant)).state, "rejected");
  assert.deepEqual(events, []);
});

for (const problem of ["changed", "missing", "config", "traversal", "symlink", "hardlink", "executable", "during-credential"]) {
  test(`independent staged read rejects ${problem} before launch and disposes the stage`, async () => {
    const { host, execute, events, specs } = setup();
    const open = host.open;
    host.open = (...args) => {
      const stage = open(...args);
      const entries = [...stage.readAll()];
      const first = entries[0];
      if (problem === "changed") first.bytes[0]++;
      if (problem === "missing") entries.pop();
      if (problem === "config") entries.push({ ...first, path: "sonar-project.properties" });
      if (problem === "traversal") Object.assign(first, { path: "../outside.ts" });
      if (problem === "symlink") Object.assign(first, { kind: "link" });
      if (problem === "hardlink") Object.assign(first, { links: 2 });
      if (problem === "executable") Object.assign(stage, { scannerDigest: pins.settingsDigest });
      if (problem === "during-credential") host.credentials.obtain = async () => { first.bytes[0]++; return randomUUID(); };
      return { ...stage, readAll: () => entries };
    };
    const result = await execute();
    assert.equal(result.state, "rejected");
    assert.equal(result.reason, "SCANNER_INPUT_REJECTED");
    assert.equal(specs.length, 0);
    assert.deepEqual(events, ["head:baseline", "open:baseline", "dispose:baseline"]);
  });
}

test("substituting the candidate after preflight cannot reuse the measured baseline", async () => {
  const { host, input, execute, specs } = setup();
  const head = host.transport.head;
  host.transport.head = async (...args) => {
    if (args[0].phase === "candidate") Object.assign(input, { candidate: input.baseline });
    return head(...args);
  };
  const result = await execute();
  assert.equal(result.state, "rejected");
  assert.equal(result.reason, "SCANNER_INPUT_REJECTED");
  assert.equal(specs.length, 1);
});

test("unavailable or invalid credential never starts a scanner or discloses the provider error", async () => {
  for (const fail of [false, true]) {
    const { host, execute, events, marker } = setup();
    host.credentials.obtain = async () => {
      if (fail) throw new Error(marker);
      return `${marker}\n`;
    };
    const result = await execute();
    assert.equal(result.state, "rejected");
    assert.equal(result.reason, "CREDENTIAL_UNAVAILABLE");
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.deepEqual(events, ["head:baseline", "open:baseline", "dispose:baseline"]);
  }
});

for (const failure of ["startup", "exit", "missing", "wrong-project", "wrong-input", "secret", "mutated", "cleanup", "timeout", "cancel"]) {
  test(`scanner ${failure}: stop and clean up without exposing output, retrying or polling`, async () => {
    const { host, marker, clock, approval, events, execute } = setup();
    const stop = new AbortController();
    const open = host.open;
    host.open = (...args) => {
      const stage = open(...args);
      return { ...stage,
        async start(...params) {
          if (failure === "startup") throw new Error(marker.repeat(1000));
          const result = await stage.start(...params);
          if (failure === "cancel" || failure === "timeout") {
            if (failure === "cancel") stop.abort(marker);
            else clock.advance(approval.expiresAt);
            return new Promise<never>(() => {});
          }
          if (failure === "exit") return { ...result, exitCode: 1 };
          if (failure === "missing") return { exitCode: 0 };
          if (failure === "wrong-project") Object.assign(result.metadata!, { project: "shadow0378_codeguardian-ai" });
          if (failure === "wrong-input") Object.assign(result.metadata!, { inputDigest: pins.settingsDigest });
          if (failure === "secret") Object.assign(result.metadata!, { taskId: marker });
          if (failure === "mutated") stage.readAll()[0].bytes[0]++;
          return result;
        },
        dispose() {
          const receipt = stage.dispose();
          if (failure === "cleanup") throw new Error(marker);
          return receipt;
        }
      };
    };
    const result = await execute(stop.signal);
    assert.equal(result.state, failure === "cancel" ? "cancelled" : failure === "timeout" ? "timed-out" : "reconciliation-required");
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.equal((await execute()).state, "reconciliation-required");
    assert.equal(events.at(-1), "dispose:baseline");
    assert.equal(events.filter(e => e.startsWith("dispose")).length, 1);
    assert.ok(!events.some(e => e.startsWith("poll") || e.endsWith("candidate")));
  });
}

test("unsupported provenance or a changed main head prevents the affected submission", async () => {
  for (const unsupported of [true, false]) {
    const { host, execute, specs } = setup();
    const head = host.transport.head;
    host.transport.head = async (...args) => {
      if (unsupported) return { status: "unsupported" };
      const result = await head(...args);
      if (args[0].phase === "candidate") Object.assign(result, { analysisId: "intervening" });
      return result;
    };
    const result = await execute();
    assert.equal(result.state, "evidence-unavailable");
    assert.equal(result.reason, "CAPABILITY_UNAVAILABLE");
    assert.equal(specs.length, unsupported ? 0 : 1);
  }
});

test("only correlated, successful compute tasks can advance to retrieval", async () => {
  for (const change of ["wrong-task", "project", "failed", "cancelled", "unsupported"]) {
    const { host, execute, events } = setup();
    const poll = host.transport.poll;
    host.transport.poll = async (...args) => {
      if (change === "unsupported") return { status: "unsupported" };
      const result = await poll(...args);
      if (!("reply" in result)) return result;
      if (change === "wrong-task") Object.assign(result.reply, { taskId: "unrelated" });
      else if (change === "project") Object.assign(result, { destination: { ...result.destination, project: "other" } });
      else return { destination: result.destination, reply: { status: change === "failed" ? "failed" : "cancelled",
        taskId: args[0].taskId, operationDigest: args[0].operationDigest } };
      return result;
    };
    const result = await execute();
    assert.equal(result.state, change === "wrong-task" ? "rejected" : change === "failed" || change === "cancelled" ? change : "evidence-unavailable");
    assert.equal(events.includes("capture:baseline"), false);
  }
});

for (const problem of ["missing-target", "unsupported", "stale", "page-count", "page-id", "page-order", "duplicate",
  "analysis", "intervening", "ambiguous", "replay", "genuine", "scope", "missing-resolution"]) {
  test(`a passing candidate gate cannot compensate for ${problem}`, async () => {
    const { host, execute, specs, observations, pair } = setup();
    const capture = host.transport.capture;
    host.transport.capture = async (...args) => {
      const result = await capture(...args);
      const phase = problem === "missing-target" ? "baseline" : "candidate";
      if (args[0].phase !== phase || result.status !== "synthetic-capture/v1") return result;
      const { analysis, pages, snapshot } = result;
      if (problem === "unsupported") return { status: "unsupported" };
      if (problem === "missing-target" || problem === "missing-resolution") Object.assign(analysis, { target: undefined });
      if (problem === "stale") Object.assign(analysis, { startedAt: observations.baseline.startedAt });
      if (problem === "page-count") Object.assign(result, { pageCount: 3 });
      if (problem === "page-id") Object.assign(pages[1], { analysisId: "other" });
      if (problem === "page-order") Object.assign(pages[1], { index: 1 });
      if (problem === "duplicate") Object.assign(pages[1], { findings: pages[0].findings });
      if (problem === "analysis") Object.assign(analysis, { analysisId: "unrelated" });
      if (problem === "intervening") Object.assign(snapshot, { previousAnalysisId: "unknown" });
      if (problem === "ambiguous") Object.assign(snapshot, { targetMatches: 2 });
      if (problem === "replay") {
        Object.assign(result, { operationDigest: canonicalDigest({ requestDigest: pair.requestDigest, phase: "baseline" }) });
      }
      if (problem === "genuine") Object.assign(analysis, { verified: true, externalConfirmation: true });
      if (problem === "scope") Object.assign(analysis.destination, { scopeDigest: pins.scannerDigest });
      return result;
    };
    const result = await execute();
    assert.notEqual(result.state, "evaluated");
    assert.equal(result.externalConfirmation, false);
    assert.equal(specs.length, problem === "missing-target" ? 1 : 2);
  });
}

test("completed analyses and a passing gate do not resolve an open candidate issue", async () => {
  const { execute, observations } = setup();
  Object.assign(observations.candidate.target, { status: "open" });
  const result = await execute();
  assert.equal(result.state, "evaluated");
  assert.equal(result.assessment.qualityGate, "passed");
  assert.equal(result.assessment.reason, "TARGET_PRESENT");
  assert.equal(result.assessment.outcome, "rejected");
});
