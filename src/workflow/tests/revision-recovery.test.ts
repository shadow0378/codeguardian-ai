import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { sha256 } from "../../agents/code-repair/index.js";
import { resumeWorkflow, startWorkflow, type RevisionRequest } from "../index.js";
import { approval, before, patch, policy, reviewedFixture, runId, target } from "./revision-fixture.js";

async function interrupted(t: TestContext) {
  const fixture = await reviewedFixture(t);
  await assert.rejects(startWorkflow(target, { ...fixture.options, onCheckpoint(stage) {
    if (stage === "repair") throw new Error("Stop before verification");
  } }, runId));
  assert.equal((await fixture.read()).stage, "verify");
  return fixture;
}

test("a reviewed immutable revision traverses the five agents without exporting the capability or changing the source", async t => {
  const { git, options, read, requests, calls } = await reviewedFixture(t);
  const original = await readFile(git.blob.file);
  const status = await startWorkflow(target, options, runId);
  const state = await read();
  assert.equal(status.status, "succeeded", JSON.stringify(state.checkpoint.events));
  assert.equal(status.attempts, 1);
  assert.equal(status.verified, 1);
  assert.deepEqual(requests.map(r => r.stage), ["repair", "verify"]);
  assert.notEqual(requests[0].challenge, requests[1].challenge);
  const [artifact] = state.artifacts;
  assert.equal(artifact.baseHash, sha256(before));
  assert.match(artifact.bindingHash!, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(join(options.root, runId, `${artifact.patchRef.slice(13)}.patch`), "utf8"), patch);
  assert.deepEqual(await readFile(git.blob.file), original);
  const [verification] = state.checkpoint.verifications;
  assert.equal(verification.patchRef, artifact.patchRef);
  assert.equal(verification.checks.find(check => check.name === "expected-change")?.status, "passed");
  assert.equal(verification.checks.find(check => check.name === "sonarqube")?.status, "skipped");
  assert.deepEqual(state.checkpoint.events.filter(e => e.status === "succeeded").map(e => e.step.agent), [
    "repository-scanner", "task-planner", "code-repair", "quality-verifier", "morning-report-generator"
  ]);
  assert.deepEqual(Object.keys(state.channels!).sort(), ["dashboard", "email"]);
  const saved = JSON.stringify(state);
  for (const text of [git.root, policy.suiteHash, ...requests.map(r => r.challenge), "revisionHost", "expiresAt",
    "offlineFixtureEvidence", "objectRoot", "suiteHash", "approved", "fixture-number"]) {
    assert.ok(!saved.includes(JSON.stringify(text).slice(1, -1)), text);
  }
  assert.deepEqual(await resumeWorkflow(runId, options), status);
  assert.equal(requests.length, 2);
  assert.equal(calls.length, 5);
});

test("process death: missing authority and tampered patch stop recovery; a fresh host verifies the exact prior candidate once",
  { timeout: 120_000 }, async t => {
    const { options, requests, calls, read, git } = await reviewedFixture(t);
    const child = fork(new URL("./crash-worker.ts", import.meta.url), [options.root, git.root], { execArgv: ["--import", "tsx"] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("message", message => {
        if (JSON.stringify(message) !== JSON.stringify({ id: runId, stage: "repair" })) return reject(new Error("Wrong boundary"));
        child.kill("SIGKILL");
      });
      child.once("exit", (code, signal) => {
        if (child.killed && (signal || code !== 0)) resolve();
        else reject(new Error("Fixture process did not reach the durable repair checkpoint"));
      });
    });
    const prior = await read();
    assert.deepEqual(prior.omega?.nextNodeIds, ["verify"]);
    assert.equal(prior.checkpoint.verifications.length, 0);
    await assert.rejects(resumeWorkflow(runId, { ...options, revisionHost: undefined }), /Fresh revision host/);
    const file = join(options.root, runId, `${prior.artifacts[0].patchRef.slice(13)}.patch`);
    const bytes = await readFile(file);
    await appendFile(file, "tampered");
    await assert.rejects(resumeWorkflow(runId, options), /artifact/);
    await writeFile(file, Buffer.alloc(512 * 1024 + 1));
    await assert.rejects(resumeWorkflow(runId, options), /artifact/);
    await writeFile(file, Buffer.of(0xff));
    await assert.rejects(resumeWorkflow(runId, options), /artifact/);
    assert.equal(requests.length, 0);
    await writeFile(file, bytes);
    const status = await resumeWorkflow(runId, options);
    assert.equal(status.verified, 1);
    assert.deepEqual(requests.map(request => request.stage), ["verify"]);
    assert.equal(calls.length, 0);
    assert.deepEqual(await readFile(file), bytes);
    const recovered = await read();
    assert.deepEqual(recovered.artifacts, prior.artifacts);
    assert.deepEqual(recovered.checkpoint.repairs, prior.checkpoint.repairs);
    assert.equal(recovered.checkpoint.verifications.length, 1);
    assert.deepEqual(await resumeWorkflow(runId, options), status);
    assert.equal(requests.length, 1);
  });

test("replaying the prior repair decision is not fresh authorization for verification", async t => {
  const { options, requests, read } = await interrupted(t);
  const stale = approval(requests[0]);
  const status = await resumeWorkflow(runId, { ...options, revisionHost: { ...options.revisionHost, async approve() { return stale; } } });
  assert.equal(status.verified, 0);
  assert.equal(status.checks, 0);
  assert.equal((await read()).checkpoint.tasks[0].error?.code, "AUTHORIZATION_REQUIRED");
});

test("a substituted candidate with recomputed checksums still needs independent approval", async t => {
  const { options, read } = await interrupted(t);
  const state = await read();
  const [artifact] = state.artifacts;
  const changed = patch.replace("Number.parseInt('42'", "Number.parseInt('43'");
  assert.notEqual(changed, patch);
  const hash = sha256(JSON.stringify([runId, artifact.taskId, 0, target.baseCommit, artifact.baseHash, changed]));
  const forged = JSON.parse(JSON.stringify(state).replaceAll(artifact.patchRef, `patch:sha256:${hash}`));
  const dir = join(options.root, runId);
  await writeFile(join(dir, `${hash}.patch`), changed, { flag: "wx" });
  await writeFile(join(dir, "checkpoint.json"), JSON.stringify({ state: forged, digest: sha256(JSON.stringify(forged)) }));
  const result = await resumeWorkflow(runId, options);
  assert.equal(result.checks, 0);
  assert.equal((await read()).checkpoint.tasks[0].error?.code, "AUTHORIZATION_REQUIRED");
});

test("changing the workspace after repair blocks structural verification on recovery", async t => {
  const { options, git, read } = await interrupted(t);
  await writeFile(git.blob.file, await readFile(git.tree.file));
  const result = await resumeWorkflow(runId, options);
  assert.equal(result.verified, 0);
  assert.equal(result.attempts, 1);
  const [verification] = (await read()).checkpoint.verifications;
  assert.equal(verification.checks.find(check => check.name === "base-snapshot")?.status, "failed");
  assert.equal(verification.checks.find(check => check.name === "expected-change")?.status, "skipped");
});

test("a trusted requirement for candidate analysis remains blocking after structural recognition", async t => {
  const { options, read } = await reviewedFixture(t);
  const strict = { ...policy, requireSonar: true };
  const result = await startWorkflow(target, { ...options, revisionHost: { ...options.revisionHost, policy: strict,
    async approve(request: RevisionRequest) { return { ...approval(request), policy: strict }; } } }, runId);
  assert.equal(result.verified, 0);
  const [verification] = (await read()).checkpoint.verifications;
  assert.equal(verification.checks.find(check => check.name === "expected-change")?.status, "passed");
  assert.equal(verification.checks.find(check => check.name === "sonarqube")?.status, "skipped");
  assert.equal(verification.outcome.status, "failed");
  assert.equal(verification.outcome.error.code, "CHECK_UNAVAILABLE");
});

test("even a freshly approved replacement suite cannot change the recorded policy", async t => {
  const { options, read } = await interrupted(t);
  const replacement = { ...policy, suiteHash: sha256("different-suite") };
  const result = await resumeWorkflow(runId, { ...options, revisionHost: { ...options.revisionHost, policy: replacement,
    async approve(request: RevisionRequest) { return { ...approval(request), policy: replacement }; } } });
  assert.equal(result.verified, 0);
  assert.equal(result.checks, 0);
  assert.equal((await read()).checkpoint.tasks[0].error?.code, "INVALID_ARTIFACT");
});
