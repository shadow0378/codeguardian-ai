import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import { simulation } from "./simulation.js";

test("pending and processing are bounded observations, not another submission", async () => {
  const { input, approval, provider, calls, run } = simulation();
  const respond = provider.respond;
  const delays = ["pending", "pending", "processing", "processing"] as const;
  let reads = 0;
  provider.respond = async (command, signal) => {
    if (command.action === "poll" && reads < delays.length) {
      return { operationDigest: command.operationDigest, status: delays[reads++], taskId: command.taskId };
    }
    return respond(command, signal);
  };
  const result = await run(input, approval);
  assert.equal(result.state, "evaluated");
  assert.equal(calls.filter(c => c.action === "submit").length, 2);
  assert.deepEqual(result.trace.filter(e => e.phase === "baseline").map(e => e.step),
    ["submission-requested", "submitted", ...delays, "completed", "retrieved", "validated"]);
});

test("missing, expired or mismatched simulated grants cannot dispatch, including an unapproved manifest alone", async () => {
  const { input, approval, clock, calls, run } = simulation();
  for (const grant of [undefined, { ...approval, expiresAt: clock.now() }, { ...approval, requestDigest: sha256("another") },
    { ...approval, authorizationRef: sha256("other") }, { ...approval, expiresAt: approval.expiresAt + 1 }]) {
    assert.equal((await run(input, grant)).state, "rejected");
  }
  assert.equal(calls.length, 0);
});

test("a failed baseline stops the candidate; a passing PR gate cannot repair an open target", async () => {
  const first = simulation();
  Object.assign(first.observations.baseline.target, { status: "fixed" });
  const missing = await first.run(first.input, first.approval);
  assert.equal(missing.state, "evidence-unavailable");
  assert.equal(missing.reason, "BASELINE_NOT_REPRODUCED");
  assert.ok(first.calls.every(call => call.phase === "baseline"));
  const second = simulation({ kind: "pullRequest", id: "27" });
  Object.assign(second.observations.candidate.target, { status: "open" });
  const result = await second.run(second.input, second.approval);
  assert.equal(result.state, "evaluated");
  assert.equal(result.assessment.qualityGate, "passed");
  assert.equal(result.assessment.reason, "TARGET_PRESENT");
  assert.equal(result.assessment.outcome, "rejected");
  const third = simulation({ kind: "pullRequest", id: "27" });
  Object.assign(third.observations.candidate.destination.context, { id: "26" });
  assert.equal((await third.run(third.input, third.approval)).state, "evidence-unavailable");
});

for (const [status, state] of [["failed", "failed"], ["cancelled", "cancelled"], ["submitted", "rejected"],
  ["pending", "timed-out"]] as const) {
  test(`polling ${status} never retrieves evidence or retries submission`, async () => {
    const { input, approval, run, provider, calls } = simulation();
    const respond = provider.respond;
    provider.respond = async (c, signal) => c.action === "poll" ?
      { operationDigest: c.operationDigest, taskId: c.taskId, status } : respond(c, signal);
    assert.equal((await run(input, approval)).state, state);
    assert.equal(calls.length, status === "pending" ? 6 : 2);
  });
}

test("processing cannot regress to pending or acknowledge a different operation", async () => {
  for (const replay of [false, true]) {
    const { input, approval, provider, run } = simulation();
    const respond = provider.respond;
    let processing = false;
    provider.respond = async (c, signal) => {
      if (c.action !== "poll") return respond(c, signal);
      const status = processing ? "pending" : "processing";
      processing = true;
      return { operationDigest: replay ? sha256("replay") : c.operationDigest, status, taskId: c.taskId };
    };
    const result = await run(input, approval);
    assert.equal(result.state, "rejected");
    assert.equal(result.reason, replay ? "IDENTITY_MISMATCH" : "INVALID_TRANSITION");
  }
});

test("completed tasks with missing evidence remain unavailable", async () => {
  const { input, approval, provider, run } = simulation();
  const respond = provider.respond;
  provider.respond = async (c, signal) => c.action === "retrieve" ?
    { status: "unavailable", operationDigest: c.operationDigest } : respond(c, signal);
  assert.equal((await run(input, approval)).state, "evidence-unavailable");
});

test("ambiguous or thrown submission remains claimed without leaking provider messages", async () => {
  for (const throws of [false, true]) {
    const { input, approval, provider, run, calls } = simulation();
    provider.respond = async c => {
      if (throws) throw new Error("private provider details");
      return { status: "ambiguous", operationDigest: c.operationDigest };
    };
    const result = await run(input, approval);
    assert.equal(result.state, "reconciliation-required");
    assert.doesNotMatch(JSON.stringify(result), /private provider details/);
    const duplicate = await run(input, approval);
    assert.equal(duplicate.state, "rejected");
    assert.equal(duplicate.reason, "DUPLICATE");
    assert.equal(calls.length, 1);
  }
});

test("concurrent and completed replays cannot repeat the same attempt", async () => {
  const { input, approval, calls, run } = simulation();
  const [one, two] = await Promise.all([run(input, approval), run(input, approval)]);
  assert.equal(one.state, "evaluated");
  assert.equal(two.state, "rejected");
  assert.equal((await run(input, approval)).state, "rejected");
  assert.equal(calls.length, 6);
});

for (const action of ["submit", "poll"] as const) {
  test(`candidate cannot replay baseline ${action} identity`, async () => {
    const { input, approval, provider, run } = simulation();
    const respond = provider.respond;
    provider.respond = async (c, signal) => {
      const reply = await respond(c, signal);
      if (c.phase === "candidate" && c.action === action) {
        Object.assign(reply, action === "submit" ? { taskId: "baseline-task" } : { analysisId: "baseline-analysis" });
      }
      return reply;
    };
    const result = await run(input, approval);
    assert.equal(result.state, "rejected");
    assert.equal(result.reason, "DUPLICATE");
  });
}

for (const stop of ["cancel", "deadline", "expiry"] as const) {
  test(`a hung poll cannot outlive ${stop}`, async () => {
    const { input, approval, provider, run, clock, calls } = simulation();
    const control = new AbortController();
    const grant = { ...approval, expiresAt: stop === "expiry" ? clock.now() + 10 : approval.expiresAt };
    const respond = provider.respond;
    provider.respond = async (c, signal) => {
      if (c.action !== "poll") return respond(c, signal);
      if (stop === "cancel") control.abort("private reason");
      else clock.advance(grant.expiresAt);
      return new Promise<never>(() => {});
    };
    const result = await run(input, grant, control.signal);
    assert.equal(result.state, { cancel: "cancelled", deadline: "timed-out", expiry: "rejected" }[stop]);
    assert.equal(calls.length, 2);
    assert.doesNotMatch(JSON.stringify(result), /private reason/);
  });
}

test("pre-cancellation, backwards clock and source mutation stop dispatch", async () => {
  const { input, approval, provider, run, clock, calls } = simulation();
  assert.equal((await run(input, approval, AbortSignal.abort())).state, "cancelled");
  clock.time--;
  assert.equal((await run(input, approval)).state, "rejected");
  assert.equal(calls.length, 0);
  clock.time++;
  const respond = provider.respond;
  provider.respond = async (c, signal) => {
    if (c.action === "retrieve") input.candidate.files[0].bytes[0] = 65;
    return respond(c, signal);
  };
  assert.equal((await run(input, approval)).state, "rejected");
  assert.ok(calls.every(call => call.phase === "baseline"));
});
