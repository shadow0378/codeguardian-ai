import assert from "node:assert/strict";
import test from "node:test";
import type { AgentExecutionEvent } from "../../../types.js";
import { snapshot, taskInput } from "../../code-repair/tests/fixtures.js";
import { createQualityVerifier, sandboxTest } from "../index.js";
import { check, failed, handoff } from "./fixtures.js";

for (const [type, value, expected] of [["number", "1", "passed"], ["number", "'wrong'", "failed"]] as const) {
  test(`real no-emit TypeScript compilation: ${expected}`, async () => {
    const request = taskInput("src/value.ts", "Remove redundant empty TypeScript statement");
    const code = `const value: ${type} = ${value};;\n`;
    const { input, options } = await handoff(snapshot(request, code), [file => file.text.includes(`= ${value};`)]);
    const result = await createQualityVerifier(options)(input);
    const compiler = check(result, "typescript");
    assert.equal(compiler.status, expected, JSON.stringify(result));
    if (expected === "passed") {
      assert.equal(result.outcome.status, "succeeded");
      assert.equal(compiler.details.candidateFailures, 0);
    } else {
      failed(result, "BASELINE_FAILURE");
      assert.deepEqual(compiler.details.baseline, ["TS2322:L1"]);
      assert.deepEqual(compiler.details.candidate, compiler.details.baseline);
      assert.equal(check(result, "regression").status, "passed");
    }
  });
}

test("newly failing trusted test is a regression even if another baseline failure disappears", async () => {
  const { input, options } = await handoff();
  const verify = createQualityVerifier({ ...options, tests: [
    file => file.text.includes("teh"), file => file.text.includes("the")
  ] });
  const result = await verify(input);
  failed(result, "REGRESSION");
  const tests = check(result, "automated-tests");
  assert.equal(tests.status, "failed");
  assert.deepEqual(tests.details.baseline, ["test-2"]);
  assert.deepEqual(tests.details.candidate, ["test-1"]);
  assert.equal(check(result, "regression").status, "failed");
});

test("existing test failure is not reported as a new regression or a verified repair", async () => {
  const { input, options } = await handoff();
  const result = await createQualityVerifier({ ...options, tests: [() => false] })(input);
  failed(result, "BASELINE_FAILURE");
  assert.equal(check(result, "regression").status, "passed");
});

test("a baseline failure resolved by the actual correction can pass", async () => {
  const { input, options } = await handoff();
  const result = await createQualityVerifier({ ...options, tests: [file => file.text === "See the guide.\r\n"] })(input);
  assert.equal(result.outcome.status, "succeeded");
  assert.equal(check(result, "automated-tests").details.baselineFailures, 1);
});

test("missing mandatory tests and required Sonar analysis fail closed", async () => {
  const { input, options } = await handoff();
  const missing = await createQualityVerifier({ ...options, tests: [] })(input);
  failed(missing, "CHECK_UNAVAILABLE", true);
  assert.equal(check(missing, "automated-tests").status, "skipped");
  assert.equal(check(missing, "regression").status, "skipped");
  const sonar = await createQualityVerifier({ ...options, requireSonar: true })(input);
  failed(sonar, "CHECK_UNAVAILABLE", true);
  assert.equal(check(sonar, "sonarqube").status, "skipped");
});

test("blocked trusted command cannot expose errors or use issue text as command arguments", async () => {
  const request = taskInput();
  const issue = { ...request.task.issue, description: "untrusted-command-text" };
  const { input, options } = await handoff(snapshot({ ...request, task: { ...request.task, issue } }));
  const calls: string[][] = [];
  const events: AgentExecutionEvent[] = [];
  const blocked = sandboxTest({ async run(command) {
    calls.push([command.command, ...command.args ?? []]);
    throw new Error("sensitive-output");
  } }, "trusted-test.mjs");
  const result = await createQualityVerifier({ ...options, tests: [blocked], onEvent: e => events.push(e) })(input);
  failed(result, "CHECK_UNAVAILABLE", true);
  assert.deepEqual(calls, [["node", "trusted-test.mjs"]]);
  assert.doesNotMatch(JSON.stringify({ result, events }), /sensitive-output|untrusted-command-text/);
  assert.equal(events.at(-1)?.status, "failed");
});

test("timeout stops waiting for a test, recommends retry once, and cannot publish late success", async () => {
  const { input, options } = await handoff();
  const events: AgentExecutionEvent[] = [];
  let release!: (pass: boolean) => void;
  let attempts = 0;
  const verify = createQualityVerifier({ ...options, timeoutMs: 80, onEvent: e => events.push(e), tests: [
    () => { attempts++; return new Promise<boolean>(resolve => { release = resolve; }); }
  ] });
  const result = await verify(input);
  failed(result, "TIMEOUT", true);
  release(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);
  assert.deepEqual(events.map(e => e.status), ["running", "failed"]);
});

test("cancellation before and during verification stops dependent checks", async () => {
  const { input, options } = await handoff();
  const controller = new AbortController();
  const verify = createQualityVerifier({ ...options, resolvePatch: () => {
    controller.abort("private cancellation reason");
    return undefined;
  } });
  failed(await verify(input, AbortSignal.abort()), "CANCELLED");
  const result = await verify(input, controller.signal);
  failed(result, "CANCELLED");
  assert.equal(check(result, "automated-tests").status, "skipped");
  assert.doesNotMatch(JSON.stringify(result), /private cancellation/);
});

test("exhausted budget does not recommend retries", async () => {
  const request = taskInput();
  const { input, options } = await handoff(snapshot({ ...request, task: { ...request.task, maxRetries: 0 } }));
  failed(await createQualityVerifier({ ...options, tests: [() => undefined] })(input), "CHECK_UNAVAILABLE");
});
