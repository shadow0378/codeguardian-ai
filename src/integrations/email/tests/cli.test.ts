import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runCommand } from "../cli.js";
import { setup } from "./fixtures.js";

test("preview and status are offline without configuration or credentials", async t => {
  const { root, counts, dependencies } = await setup(t);
  const offline = { ...dependencies, env: {} };
  assert.equal((await runCommand(["preview"], offline)).status, "preview");
  const html = await readFile(join(root, "preview.html"), "utf8");
  assert.match(html, /Morning briefing/);
  assert.match(html, /verified on attempt 2/);
  assert.equal((await runCommand(["status", "--run-id", "missing"], offline)).status, "not_found");
  assert.equal(counts.connect, 0);
});

test("verify authenticates without sending and sanitizes failure while delivery is disabled", async t => {
  const { dependencies, env, counts, sent, transport } = await setup(t);
  env.EMAIL_ENABLED = "false";
  assert.equal((await runCommand(["verify"], dependencies)).status, "verified");
  assert.equal(counts.verify, 1);
  transport.verify = async () => { throw Object.assign(new Error(env.SMTP_PASSWORD), { code: "EAUTH" }); };
  assert.deepEqual(await runCommand(["verify"], dependencies), { status: "failed", code: "AUTH_FAILED" });
  assert.equal(sent.length, 0);
  assert.equal(counts.close, 2);
});

test("one test message requires confirmation, enabled delivery, one recipient and a stable test ID", async t => {
  const { dependencies, env, sent, counts } = await setup(t);
  const args = ["test", "--confirm-send", "--run-id", "test-001"];
  assert.equal((await runCommand(["test", "--run-id", "test-001"], dependencies)).status, "not_authorized");
  env.EMAIL_ENABLED = "false";
  assert.equal((await runCommand(args, dependencies)).status, "disabled");
  env.EMAIL_ENABLED = "true";
  env.EMAIL_TO = "one@test.invalid,two@test.invalid";
  assert.equal((await runCommand(args, dependencies)).status, "invalid");
  assert.equal(counts.connect, 0);
  env.EMAIL_TO = "one@test.invalid";
  assert.equal((await runCommand(args, dependencies)).status, "accepted");
  assert.equal((await runCommand(args, dependencies)).status, "duplicate");
  assert.match(sent[0].subject, /^\[TEST/);
  assert.equal(sent.length, 1);
  assert.equal((await runCommand(["status", "--test", "--run-id", "test-001"], dependencies)).status, "accepted");
  assert.equal((await runCommand(["status", "--run-id", "test-001"], dependencies)).status, "not_found");
});
