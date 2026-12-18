import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { sha256 } from "../../agents/code-repair/index.js";
import { inspectWorkflow, resumeWorkflow, startWorkflow, type Stage } from "../index.js";
import { demoTarget } from "../offline.js";
import { fixture } from "./fixtures.js";

function interruptAfter(point: Stage) {
  return (stage: Stage) => {
    if (stage === point) throw new Error("Test host stopped at the durable boundary.");
  };
}

test("abrupt child termination after repair: fresh process verifies the original bytes without repeating work",
  { timeout: 120_000 }, async t => {
    const { root, options, calls, read } = await fixture(t);
    const child = fork(new URL("./crash-worker.ts", import.meta.url), [root], { execArgv: ["--import", "tsx"] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    const stopped = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("message", message => {
        if (JSON.stringify(message) !== JSON.stringify({ id: "killed", stage: "repair" })) {
          reject(new Error("Unexpected checkpoint handshake."));
          return;
        }
        child.kill("SIGKILL");
      });
      child.once("exit", (code, signal) => {
        if (child.killed && (signal || code !== 0)) resolve();
        else reject(new Error("Worker did not reach the process crash boundary."));
      });
    });
    await stopped;
    const before = await read("killed");
    assert.equal(before.stage, "verify");
    assert.deepEqual(before.omega?.nextNodeIds, ["verify"]);
    assert.equal(before.checkpoint.verifications.length, 0);
    const result = await resumeWorkflow("killed", options);
    assert.equal(result.verified, 1);
    assert.equal(calls.length, 0);
    const after = await read("killed");
    assert.deepEqual(after.checkpoint.run, before.checkpoint.run);
    assert.deepEqual(after.checkpoint.repairs, before.checkpoint.repairs);
    assert.deepEqual(after.artifacts, before.artifacts);
    assert.deepEqual(after.logs.filter(e => e.kind === "stage.completed").map(e => e.stage),
      ["scan", "plan", "repair", "verify", "report"]);
    assert.equal(new Set(after.logs.map(e => e.omegaRunId).filter(Boolean)).size, 2);
    assert.equal(after.channels?.dashboard.report.verified[0].patchRef, before.artifacts[0].patchRef);
  });

test("missing, substituted and mismatched repair artifacts cannot be silently regenerated", async t => {
  const { root, options, calls, read } = await fixture(t);
  await assert.rejects(startWorkflow(demoTarget, { ...options, onCheckpoint: interruptAfter("repair") }, "artifact"));
  const { artifacts } = await read("artifact");
  const file = join(root, "artifact", `${artifacts[0].patchRef.split(":").at(-1)}.patch`);
  const original = await readFile(file);
  await rm(file);
  await assert.rejects(resumeWorkflow("artifact", options), /artifact/);
  await writeFile(file, Buffer.concat([original, Buffer.from("tampered")]));
  await assert.rejects(resumeWorkflow("artifact", options), /artifact/);
  await writeFile(file, original);
  const result = await resumeWorkflow("artifact", { ...options, async authorize(input, signal) {
    const grant = (await options.authorize!(input, signal))!;
    return { ...grant, workspace: { ...grant.workspace, baseHash: "0".repeat(64) } };
  } });
  assert.equal(result.status, "failed");
  assert.equal(result.verified, 0);
  assert.equal(calls.length, 5);
});

test("corruption, missing state, incompatible versions, foreign mode and traversal stop before execution", async t => {
  const { root, options, calls, read } = await fixture(t);
  await assert.rejects(resumeWorkflow("absent", options));
  await assert.rejects(inspectWorkflow("../outside", root), /Invalid workflow run ID/);
  await assert.rejects(startWorkflow(demoTarget, { ...options, onCheckpoint: interruptAfter("scan") }, "broken"));
  await assert.rejects(resumeWorkflow("broken", { root, mode: "live" }), /identity/);
  const path = join(root, "broken", "checkpoint.json");
  const state = await read("broken");
  const incompatible = { ...state, version: 99 };
  for (const body of ["{", JSON.stringify({ digest: "wrong", state }),
    JSON.stringify({ digest: sha256(JSON.stringify(incompatible)), state: incompatible })]) {
    await writeFile(path, body);
    await assert.rejects(resumeWorkflow("broken", options), /checkpoint/);
  }
  await rm(path);
  await assert.rejects(resumeWorkflow("broken", options), /checkpoint/);
  assert.equal(calls.length, 5);
});

test("a second writer cannot acquire the active run; a fresh grant is needed after restart", async t => {
  const { options, read } = await fixture(t);
  let locked = false;
  await assert.rejects(startWorkflow(demoTarget, { ...options, async onCheckpoint(stage) {
    if (stage !== "repair") return;
    await assert.rejects(resumeWorkflow("lock", options), /already active/);
    locked = true;
    throw new Error("Stop after concurrent resume check.");
  } }, "lock"));
  assert.ok(locked);
  const status = await resumeWorkflow("lock", { ...options, authorize: undefined });
  assert.equal(status.verified, 0);
  assert.equal((await read("lock")).checkpoint.tasks[0].status, "waiting");
});

test("restart between retries consumes the original budget and records one eventual verification", async t => {
  const { options, read, calls } = await fixture(t);
  await assert.rejects(startWorkflow(demoTarget, { ...options, onCheckpoint: interruptAfter("repair"),
    async authorize(input, signal) {
      const grant = (await options.authorize!(input, signal))!;
      return { ...grant, workspace: { ...grant.workspace, async read() {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      } } };
    } }, "retry"));
  const before = await read("retry");
  assert.equal(before.checkpoint.tasks[0].status, "retrying");
  assert.equal(before.checkpoint.tasks[0].retryCount, 1);
  const status = await resumeWorkflow("retry", options);
  assert.equal(calls.length, 5);
  assert.equal(status.verified, 1);
  const { checkpoint, channels } = await read("retry");
  assert.deepEqual(checkpoint.repairs.map(attempt => attempt.retryCount), [0, 1]);
  assert.equal(checkpoint.verifications[0].retryCount, 1);
  assert.equal(channels?.dashboard.recovery.recovered.length, 1);
});

test("a pending report delivery resumes once; a lost dashboard is rebuilt without another send", async t => {
  const { options, root, read } = await fixture(t, []);
  const sent: string[] = [];
  const host = { ...options, async deliverEmail() { sent.push("sent"); } };
  await assert.rejects(startWorkflow(demoTarget, { ...host, onCheckpoint: interruptAfter("report") }, "mail"));
  const prior = await read("mail");
  assert.equal(prior.delivery, "pending");
  assert.equal((await resumeWorkflow("mail", host)).delivery, "sent");
  const dashboard = join(root, "mail", "dashboard.json");
  await rm(dashboard);
  await resumeWorkflow("mail", host);
  assert.deepEqual(JSON.parse(await readFile(dashboard, "utf8")).report, prior.channels!.dashboard.report);
  assert.deepEqual(sent, ["sent"]);
});
