import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { claim, readDeliveryStatus } from "../../integrations/email/records.js";
import { setup } from "../../integrations/email/tests/fixtures.js";
import { api, publish } from "../../server/tests/fixtures.js";
import { resumeWorkflow, startWorkflow, type WorkflowEmail } from "../index.js";
import { demoTarget } from "../offline.js";
import { fixture } from "./fixtures.js";

async function host(t: TestContext, empty = true) {
  const workflow = await fixture(t, empty ? [] : undefined);
  const mail = await setup(t);
  const email: WorkflowEmail = { dependencies: mail.dependencies, approve: () => true };
  return { ...workflow, mail, email, options: { ...workflow.options, email } };
}

test("trusted approval sees the durable report, original run and exact recipients; resume does not send twice", async t => {
  const { root, options, mail, read } = await host(t, false);
  const { get } = await api(t, root, mail.root);
  const observed: string[] = [];
  const email: WorkflowEmail = { ...options.email, async approve({ run, branch, deliveryId, recipients }, signal) {
    const state = await read("digest");
    const dashboard = JSON.parse(await readFile(join(root, "digest", "dashboard.json"), "utf8"));
    assert.deepEqual(run, state.checkpoint.run);
    assert.deepEqual(recipients, [mail.env.EMAIL_TO]);
    assert.equal(branch, state.branch);
    assert.equal(signal.aborted, false);
    assert.deepEqual(dashboard.report, state.channels!.dashboard.report);
    assert.equal(state.endedAt, undefined);
    assert.equal(state.delivery, "sending");
    assert.equal(mail.counts.connect, 0);
    observed.push(deliveryId);
    return true;
  } };
  const result = await startWorkflow(demoTarget, { ...options, email }, "digest");
  assert.deepEqual(observed, ["digest:morning"]);
  assert.equal(result.delivery, "sent");
  assert.equal(result.verified, 1);
  assert.equal((await resumeWorkflow("digest", options)).delivery, "sent");
  assert.equal(mail.sent.length, 1);
  assert.ok(mail.sent[0].text.includes(demoTarget.branch));
  const receipt = await get<"email-status">("/api/runs/digest/email-status");
  assert.equal(receipt.delivery, "sent");
  assert.equal(receipt.digest.status, "accepted");
  assert.equal(receipt.digest.attempts, 1);
  assert.ok(receipt.digest.updatedAt);
  assert.equal((await readDeliveryStatus("digest:morning", "digest", mail.root)).status, "not_found");
  const persisted = JSON.stringify([receipt, await read("digest")]);
  for (const value of [mail.env.SMTP_HOST, mail.env.SMTP_USER, mail.env.SMTP_PASSWORD, mail.env.EMAIL_TO]) {
    assert.ok(!persisted.includes(value!));
  }
});

test("disabled or unapproved email, invalid settings and changed recipients never claim or contact SMTP", async t => {
  for (const scenario of ["disabled", "denied", "invalid", "changed"]) {
    const { options, mail } = await host(t);
    if (scenario === "disabled") mail.env.EMAIL_ENABLED = "false";
    if (scenario === "invalid") mail.env.SMTP_HOST = "";
    let approvals = 0;
    const email: WorkflowEmail = { ...options.email, approve() {
      approvals++;
      if (scenario === "changed") mail.env.EMAIL_TO = "other@test.invalid";
      return scenario !== "denied";
    } };
    const result = await startWorkflow(demoTarget, { ...options, email }, scenario);
    assert.equal(result.delivery, scenario === "invalid" ? "failed" : "disabled");
    assert.equal(approvals, ["disabled", "invalid"].includes(scenario) ? 0 : 1);
    assert.equal(mail.counts.connect, 0);
    assert.equal((await readDeliveryStatus(scenario, "digest", mail.root)).status, "not_found");
  }
});

test("a permanent SMTP failure preserves a verified report and never leaks the provider exception", async t => {
  const { root, options, mail, read } = await host(t, false);
  const { get } = await api(t, root, mail.root);
  mail.transport.send = async () => { throw Object.assign(new Error(mail.env.SMTP_PASSWORD), { code: "EAUTH" }); };
  const result = await startWorkflow(demoTarget, options, "failure");
  assert.equal(result.delivery, "failed");
  assert.equal(result.status, "succeeded");
  assert.equal(result.verified, 1);
  assert.equal((await get<"report">("/api/runs/failure/report")).metrics.verified, 1);
  const receipt = await get<"email-status">("/api/runs/failure/email-status");
  assert.equal(receipt.digest.status, "failed");
  assert.equal(receipt.delivery, "failed");
  assert.ok(!JSON.stringify([receipt, await read("failure")]).includes(mail.env.SMTP_PASSWORD!));
  assert.ok(!JSON.stringify(receipt).includes("AUTH_FAILED"));
  assert.equal((await resumeWorkflow("failure", options)).delivery, "failed");
  assert.equal(mail.counts.connect, 1);
});

test("separate approval covers a failed workflow; two delivery paths are rejected before a run starts", async t => {
  const { options, mail, read } = await host(t);
  await assert.rejects(startWorkflow(demoTarget, { ...options, async deliverEmail() {} }, "dual"), /only one/);
  const result = await startWorkflow(demoTarget, { ...options, transport: { ...options.transport, env: {} } }, "failed");
  assert.equal(result.status, "failed");
  assert.equal(result.delivery, "sent");
  assert.equal(mail.sent.length, 1);
  assert.equal((await read("failed")).channels!.dashboard.report.errors[0].code, "CONFIGURATION");
});

test("cancellation after handoff keeps a late acceptance distinct from the workflow receipt", async t => {
  const { root, options, mail } = await host(t);
  const controller = new AbortController();
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let closed!: () => void;
  const finished = new Promise<void>(resolve => { closed = resolve; });
  mail.transport.close = closed;
  mail.transport.send = async () => {
    controller.abort();
    await waiting;
    return { accepted: [mail.env.EMAIL_TO!], rejected: [] };
  };
  const result = await startWorkflow(demoTarget, { ...options, signal: controller.signal }, "late");
  release();
  assert.equal(result.delivery, "uncertain");
  await finished;
  assert.equal((await resumeWorkflow("late", options)).delivery, "uncertain");
  const { get } = await api(t, root, mail.root);
  const receipt = await get<"email-status">("/api/runs/late/email-status");
  assert.equal(receipt.delivery, "uncertain");
  assert.equal(receipt.digest.status, "accepted");
  assert.equal(mail.counts.connect, 1);
});

test("prior acceptance is idempotent; in-progress, partial and uncertain records cannot be resent", async t => {
  for (const status of ["accepted", "in_progress", "partial", "uncertain"] as const) {
    const { options, mail } = await host(t);
    const owner = await claim(mail.root, "digest", status);
    assert.ok(owner);
    await owner.save({ status, attempts: 1 });
    try {
      const result = await startWorkflow(demoTarget, options, status);
      assert.equal(result.delivery, status === "accepted" ? "sent" : "uncertain");
      await resumeWorkflow(status, options);
      assert.equal(mail.counts.connect, 0);
    } finally { owner.finish(); }
  }
});

test("a restart only sends an approved pending report; a lost sending receipt remains uncertain", async t => {
  for (const stage of ["pending", "sending"] as const) {
    const { root, options, read, mail } = await host(t);
    await assert.rejects(startWorkflow(demoTarget, { ...options, onCheckpoint(point) {
      if (point === "report") throw new Error("Stop at the report barrier");
    } }, stage));
    const before = await read(stage);
    assert.equal(before.delivery, "pending");
    if (stage === "sending") await publish(root, { ...before, delivery: "sending" });
    const after = await resumeWorkflow(stage, options);
    assert.equal(after.delivery, stage === "pending" ? "sent" : "uncertain");
    assert.deepEqual((await read(stage)).channels, before.channels);
    await resumeWorkflow(stage, options);
    assert.equal(mail.sent.length, stage === "pending" ? 1 : 0);
  }
});
