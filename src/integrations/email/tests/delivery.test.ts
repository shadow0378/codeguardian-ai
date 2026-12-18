import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createDelivery } from "../delivery.js";
import { readDeliveryStatus } from "../records.js";
import { report, setup } from "./fixtures.js";

test("disabled by default, invalid settings, missing credentials and unapproved actions never open SMTP", async t => {
  const { dependencies, env, counts, root } = await setup(t);
  const input = await report();
  const deliver = createDelivery(dependencies);
  for (const flag of [undefined, "false"]) {
    env.EMAIL_ENABLED = flag;
    assert.equal((await deliver(input)).status, "disabled");
  }
  env.EMAIL_ENABLED = "yes";
  assert.equal((await deliver(input)).status, "invalid");
  env.EMAIL_ENABLED = "true";
  assert.equal((await deliver({ ...input, authorized: false })).status, "not_authorized");
  env.SMTP_PASSWORD = undefined;
  assert.equal((await deliver(input)).code, "MISSING_CREDENTIALS");
  assert.equal(counts.connect, 0);
  assert.deepEqual(await readdir(root), []);
});

test("one accepted submission per run even with a fresh client and modified report metadata", async t => {
  const { dependencies, root, sent, counts } = await setup(t);
  const input = await report();
  const result = await createDelivery(dependencies)(input);
  assert.equal(result.status, "accepted");
  assert.equal(result.attempts, 1);
  assert.equal(result.workflowRunId, input.checkpoint.run.workflowRunId);
  assert.equal((await readDeliveryStatus(result.workflowRunId, "digest", root)).status, "accepted");
  assert.equal((await createDelivery(dependencies)({ ...input, branch: "changed" })).status, "duplicate");
  assert.equal(sent.length, 1);
  assert.equal(counts.close, 1);
  assert.ok(sent[0].html.includes("Morning briefing") && sent[0].text.includes(input.channels.email.text));
});

test("concurrent deliveries cannot enter SMTP twice", async t => {
  const { dependencies, counts, transport, env } = await setup(t);
  const input = await report();
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  transport.send = async () => { entered(); await blocked; return { accepted: [env.EMAIL_TO!], rejected: [] }; };
  const first = createDelivery(dependencies)(input);
  await started;
  const parallel = await Promise.all(Array.from({ length: 5 }, () => createDelivery(dependencies)(input)));
  finish();
  assert.equal((await first).status, "accepted");
  assert.ok(parallel.every(r => r.status === "in_progress"));
  assert.equal(counts.connect, 1);
});

test("authentication failure is permanent; SMTP errors, credentials and email contents never reach records or results", async t => {
  const { dependencies, env, root, transport, delays } = await setup(t);
  const input = await report();
  transport.send = async () => { throw Object.assign(new Error(env.SMTP_PASSWORD), { code: "EAUTH", response: env.SMTP_USER }); };
  const result = await createDelivery(dependencies)(input);
  assert.equal(result.code, "AUTH_FAILED");
  assert.equal(result.status, "failed");
  assert.equal(result.attempts, 1);
  assert.deepEqual(delays, []);
  const record = await readFile(join(root, (await readdir(root))[0]), "utf8");
  for (const value of [env.SMTP_PASSWORD!, env.SMTP_USER!, env.EMAIL_TO!, input.channels.email.subject]) {
    assert.ok(!(record + JSON.stringify(result)).includes(value));
  }
});

test("a refused STARTTLS upgrade fails without retrying or falling back to plaintext", async t => {
  const { dependencies, transport, counts, delays } = await setup(t);
  let submissions = 0;
  transport.send = async () => {
    submissions++;
    throw { code: "ETLS", command: "STARTTLS", responseCode: 454 };
  };
  const result = await createDelivery(dependencies)(await report());
  assert.equal(result.status, "failed");
  assert.equal(result.code, "TLS_FAILED");
  assert.equal(submissions, 1);
  assert.equal(counts.connect, 1);
  assert.deepEqual(delays, []);
});

test("retry a proven connection timeout and temporary rejection with bounded backoff", async t => {
  const { dependencies, env, transport, delays } = await setup(t);
  let calls = 0;
  transport.send = async () => {
    calls++;
    if (calls === 1) throw { code: "ETIMEDOUT", timeoutType: "CONNECT_TIMEOUT", command: "CONN" };
    if (calls === 2) throw { command: "DATA", responseCode: 451 };
    return { accepted: [env.EMAIL_TO!], rejected: [] };
  };
  const result = await createDelivery(dependencies)(await report());
  assert.equal(result.status, "accepted");
  assert.equal(result.attempts, 3);
  assert.deepEqual(delays, [500, 1000]);
});

test("persistent transient rejection exhausts the budget and replay cannot reset it", async t => {
  const { dependencies, transport, delays } = await setup(t);
  let calls = 0;
  transport.send = async () => { calls++; throw { responseCode: 450, command: "RCPT TO" }; };
  const input = await report();
  assert.equal((await createDelivery(dependencies)(input)).status, "failed");
  assert.equal((await createDelivery(dependencies)(input)).attempts, 3);
  assert.equal(calls, 3);
  assert.equal(delays.length, 2);
});

for (const error of [{ code: "ETIMEDOUT", command: "CONN", timeoutType: "SOCKET_TIMEOUT" },
  { code: "ECONNECTION", command: "CONN" }, { code: "ECONNRESET", command: "DATA" }, { code: "EABORT" }]) {
  test(`unknown acceptance after ${error.code} is never retried`, async t => {
    const { dependencies, counts, transport, delays } = await setup(t);
    transport.send = async () => { throw error; };
    const input = await report();
    for (let i = 0; i < 2; i++) assert.equal((await createDelivery(dependencies)(input)).status, "uncertain");
    assert.equal(counts.connect, 1);
    assert.equal(delays.length, 0);
  });
}

test("partial recipient acceptance is recorded and never resubmitted", async t => {
  const { dependencies, env, counts, transport } = await setup(t);
  env.EMAIL_TO = "one@test.invalid,two@test.invalid";
  transport.send = async () => ({ accepted: ["one@test.invalid"], rejected: ["two@test.invalid"] });
  const input = await report();
  for (let i = 0; i < 2; i++) assert.equal((await createDelivery(dependencies)(input)).status, "partial");
  assert.equal(counts.connect, 1);
});
