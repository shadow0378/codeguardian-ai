import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { branch, branches, history, offline, page, run, smell } from "../../integrations/sonarqube/fixtures/analysis.js";
import { runCommand } from "./cli.js";

function harness(t: TestContext, ...responses: unknown[]) {
  const { transport, calls } = offline(...responses);
  const direct = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected HTTP request"); });
  async function invoke(...args: string[]) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCommand(args, transport, {
      log: line => stdout.push(line), error: line => stderr.push(line)
    });
    assert.equal(direct.mock.callCount(), 0);
    const output = [...stdout, ...stderr].join("\n");
    if (transport.env.SONAR_TOKEN) assert.ok(!output.includes(transport.env.SONAR_TOKEN));
    assert.doesNotMatch(output, /authorization|bearer/i);
    return { code, stdout, stderr };
  }
  return { invoke, calls, env: transport.env };
}

test("--check-config validates placeholders offline without scanner events, values or HTTP", async t => {
  const { invoke, calls, env } = harness(t);
  const { code, stdout, stderr } = await invoke("--check-config");
  assert.equal(code, 0);
  assert.equal(stdout.length, 1);
  assert.match(stdout[0], /valid \(offline\).*authentication was not checked/i);
  for (const value of Object.values(env)) assert.ok(!stdout[0].includes(value!));
  assert.deepEqual(stderr, []);
  assert.deepEqual(calls, []);
});

test("--check-config reports missing and malformed settings without printing supplied text", async t => {
  const { invoke, calls, env } = harness(t);
  delete env.SONAR_TOKEN;
  const missing = await invoke("--check-config");
  assert.deepEqual(missing, { code: 1, stdout: [], stderr: ["SONAR_TOKEN is required."] });
  env.SONAR_TOKEN = "Bearer private-marker";
  env.SONAR_PROJECT_KEY = "private-project/other";
  env.SONAR_ORGANIZATION = "private-org:other";
  const invalid = await invoke("--check-config");
  assert.equal(invalid.code, 1);
  assert.deepEqual(invalid.stdout, []);
  assert.equal(invalid.stderr.length, 1);
  for (const key of Object.keys(env)) assert.ok(invalid.stderr[0].includes(key));
  assert.doesNotMatch(invalid.stderr[0], /private-/);
  assert.deepEqual(calls, []);
});

test("invalid or mixed arguments print usage, not a scan or the supplied arguments", async t => {
  const { invoke, calls } = harness(t);
  for (const args of [
    [], [branch], ["", run.baseCommit], ["--unknown", run.baseCommit], [branch, run.baseCommit, "extra-marker"],
    ["--check-config", run.baseCommit], [branch, "--check-config"], ["--check-config", branch, run.baseCommit]
  ]) {
    const { code, stdout, stderr } = await invoke(...args);
    assert.equal(code, 1);
    assert.deepEqual(stdout, []);
    assert.equal(stderr.length, 1);
    assert.match(stderr[0], /^Usage: .*--check-config.*<branch> <full-commit-sha>/);
    assert.doesNotMatch(stderr[0], /extra-marker|--unknown/);
  }
  assert.deepEqual(calls, []);
});

test("the positional command still emits verified scan JSON and separate evidence", async t => {
  const { invoke, calls } = harness(t, branches, history, page([smell]), branches, history);
  const { code, stdout, stderr } = await invoke(branch, run.baseCommit);
  assert.equal(code, 0);
  assert.equal(calls.length, 5);
  assert.equal(JSON.parse(stdout[0]).issues[0].description, smell.message);
  assert.equal(JSON.parse(stderr[1]).scanEvidence.revision, run.baseCommit);
  assert.equal(JSON.parse(stderr[2]).status, "succeeded");
});

test("the positional command keeps exit 2 and withholds issues for an unverified revision", async t => {
  const short = { branches: [{ name: branch, type: "SHORT" }] };
  const { invoke } = harness(t, short, page([smell]), short);
  const { code, stdout, stderr } = await invoke(branch, run.baseCommit);
  assert.equal(code, 2);
  assert.deepEqual(JSON.parse(stdout[0]).issues, []);
  assert.equal(JSON.parse(stderr[1]).scanEvidence.verification, "unverified");
});

test("the positional command rejects a short commit without HTTP or a raw exception", async t => {
  const { invoke, calls } = harness(t);
  const { code, stdout, stderr } = await invoke(branch, "short");
  assert.equal(code, 1);
  assert.deepEqual(stdout, []);
  assert.equal(JSON.parse(stderr.at(-1)!).error.code, "INVALID_INPUT");
  assert.deepEqual(calls, []);
});
