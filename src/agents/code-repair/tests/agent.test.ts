import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { AgentExecutionEvent, AgentInput, RepairResult, TaskInput } from "../../../types.js";
import { createCodeRepairAgent } from "../index.js";
import { sample, snapshot, taskInput } from "./fixtures.js";

function change({ outcome }: RepairResult) {
  assert.equal(outcome.status, "succeeded");
  return outcome.change;
}

function failed({ outcome }: RepairResult, code: string, retryable = false) {
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error.code, code);
  assert.equal(outcome.error.retryable, retryable);
}

function retry(input: TaskInput, retryCount: number): TaskInput {
  return { ...input, task: { ...input.task, status: "retrying", retryCount } };
}

test("candidate has the exact handoff shape, scoped CRLF patch, and traceable events", async () => {
  const input = taskInput();
  const events: AgentExecutionEvent[] = [];
  const repair = createCodeRepairAgent({ workspace: snapshot(input), onEvent: event => events.push(event) });
  const result = await repair(input);
  const candidate = change(result);
  const handoff: AgentInput<"quality-verifier"> = { ...input, change: candidate };
  assert.deepEqual(Object.keys(result).sort(), ["endedAt", "outcome", "retryCount", "startedAt", "taskId"]);
  assert.deepEqual(Object.keys(candidate).sort(), ["changedFiles", "patchRef", "summary"]);
  assert.equal(result.taskId, input.task.taskId);
  assert.equal(result.retryCount, 0);
  assert.ok(Date.parse(result.endedAt) >= Date.parse(result.startedAt));
  assert.deepEqual(candidate.changedFiles, ["docs/guide.md"]);
  assert.match(candidate.summary, /typo/);
  assert.match(candidate.patchRef, /^patch:sha256:[0-9a-f]{64}$/);
  assert.equal(repair.resolvePatch(handoff.change.patchRef),
    "diff --git a/docs/guide.md b/docs/guide.md\n--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -1,1 +1,1 @@\n-See teh guide.\r\n+See the guide.\r\n");
  assert.deepEqual(events.map(e => e.status), ["running", "succeeded"]);
  for (const event of events) {
    assert.equal(event.workflowRunId, input.run.workflowRunId);
    assert.equal(event.traceId, input.run.traceId);
    assert.deepEqual(event.step, { agent: "code-repair", taskId: result.taskId, retryCount: 0 });
  }
});

for (const [path, objective, source, expected, line] of [
  ["guide.txt", 'Replace "old name" with "new name"', "The old name", "+The new name\n\\ No newline at end of file"],
  ["guide.md", "Fix typo", "teh first\nteh second\n", "+the second\n", 2],
  ["src/util.ts", "Remove redundant empty statement", "const n = 1;;\n", "+const n = 1;\n"],
  ["src/util.ts", "Trim trailing whitespace", "const n = '  ';  \n", "+const n = '  ';\n"],
  ["guide.md", "Trim trailing whitespace", "Keep    internal spaces \n", "+Keep    internal spaces\n"],
  ["guide.md", "Remove trailing whitespace", "First  \nSecond \n", "+Second\n", 2]
] as const) {
  test(`${objective} in ${path} preserves surrounding text`, async () => {
    const input = taskInput(path, objective, line);
    const repair = createCodeRepairAgent({ workspace: snapshot(input, source) });
    const patch = repair.resolvePatch(change(await repair(input)).patchRef);
    assert.ok(patch?.includes(expected), patch);
  });
}

for (const [path, objective, source, code] of [
  ["doc.md", "Fix typo", "Already correct.", "NO_MATCH"],
  ["doc.md", "Fix typo", "teh and teh", "AMBIGUOUS_REPAIR"],
  ["doc.md", "Fix typo", "```ts\nteh\n```", "NO_MATCH"],
  ["doc.md", "Trim trailing whitespace", "    indented code \n", "NO_MATCH"],
  ["doc.md", "Trim trailing whitespace", "  \tindented code \n", "NO_MATCH"],
  ["doc.md", "Trim trailing whitespace", "See `inline code` here \n", "NO_MATCH"],
  ["doc.md", "Trim trailing whitespace", "See <em>markup</em> here \n", "NO_MATCH"],
  ["doc.md", "Trim trailing whitespace", "Keep hard break  \n", "NO_MATCH"],
  ["doc.md", 'Replace "old" with "new  "', "old\n", "NO_MATCH"],
  ["a.ts", "Trim trailing whitespace", "const text = `one  \ntwo`;", "NO_MATCH"],
  ["a.ts", "Remove redundant empty statement", "while (next());", "NO_MATCH"],
  ["a.ts", "Remove redundant empty statement", "const x = 1\n;[1].map(f);", "NO_MATCH"],
  ["a.ts", "Fix typo", "const msg = 'teh';", "UNSUPPORTED_TASK"],
  ["doc.md", "Run arbitrary commands", sample, "UNSUPPORTED_TASK"]
]) {
  test(`refuses ${JSON.stringify(source)} for ${objective}`, async () => {
    const input = taskInput(path, objective);
    failed(await createCodeRepairAgent({ workspace: snapshot(input, source) })(input), code);
  });
}

test("replays and coalesces identical attempts, without sharing mutable results", async () => {
  const input = taskInput();
  const workspace = snapshot(input);
  let reads = 0;
  const repair = createCodeRepairAgent({ workspace: { ...workspace, async read(signal) {
    reads++;
    return workspace.read(signal);
  } } });
  const [a, b] = await Promise.all([repair(input), repair(input)]);
  assert.equal(reads, 1);
  assert.deepEqual(a, b);
  assert.notEqual(change(a), change(b));
  assert.deepEqual(await repair(input), a);
  failed(await repair({ ...input, task: { ...input.task, objective: "Trim trailing whitespace" } }), "ATTEMPT_CONFLICT");
  failed(await repair(retry(input, 1)), "RETRY_NOT_ALLOWED");
  failed(await repair(retry(input, 2)), "RETRY_NOT_ALLOWED");
});

test("a malformed direct call is rejected before reading the snapshot", async () => {
  const input = taskInput();
  const repair = createCodeRepairAgent({ workspace: snapshot(input) });
  failed(await repair(JSON.parse("{}")), "INVALID_INPUT");
  failed(await repair({ ...input, task: { ...input.task, retryCount: -1 } }), "INVALID_INPUT");
});

test("an unavailable bounded diff cannot be mistaken for a candidate", async () => {
  const input = taskInput();
  const workspace = snapshot(input, "teh\n" + "line\n".repeat(1500));
  failed(await createCodeRepairAgent({ workspace })(input), "DIFF_UNAVAILABLE");
});

test("transient failures are sanitized and only retried under a new coordinator identity", async () => {
  const input = taskInput();
  const events: AgentExecutionEvent[] = [];
  let reads = 0;
  const repair = createCodeRepairAgent({ onEvent: e => events.push(e), workspace: {
    ...snapshot(input), async read() {
      reads++;
      throw Object.assign(new Error("private-output"), { code: "EBUSY" });
    }
  } });
  const result = await repair(input);
  failed(result, "WORKSPACE_BUSY", true);
  assert.deepEqual(await repair(input), result);
  assert.equal(reads, 1);
  assert.doesNotMatch(JSON.stringify({ result, events }), /private-output/);
  failed(await repair(retry(input, 1)), "WORKSPACE_BUSY", true);
  failed(await repair(retry(input, 2)), "WORKSPACE_BUSY");
  failed(await repair(retry(input, 3)), "RETRY_LIMIT");
  assert.equal(reads, 3);
});

test("timeout aborts a late read without publishing; the coordinator can retry", async () => {
  const input = taskInput();
  const workspace = snapshot(input);
  const expected = change(await createCodeRepairAgent({ workspace })(input));
  let release!: (bytes: Uint8Array) => void;
  let observed!: AbortSignal;
  const repair = createCodeRepairAgent({ timeoutMs: 40, workspace: { ...workspace, async read(signal) {
    if (observed) return workspace.read(signal);
    observed = signal;
    return new Promise<Uint8Array>(resolve => { release = resolve; });
  } } });
  const pending = repair(input);
  failed(await repair(retry(input, 1)), "BUSY", true);
  failed(await pending, "TIMEOUT", true);
  assert.ok(observed.aborted);
  release(Buffer.from(sample));
  await setImmediate();
  assert.equal(repair.resolvePatch(expected.patchRef), undefined);
  const next = await repair(retry(input, 1));
  assert.equal(next.retryCount, 1);
  assert.notEqual(change(next).patchRef, expected.patchRef);
});

test("honours cancellation before and during a read", async () => {
  const input = taskInput();
  const controller = new AbortController();
  const repair = createCodeRepairAgent({ workspace: { ...snapshot(input), async read() {
    controller.abort("private reason");
    return Buffer.from(sample);
  } } });
  failed(await repair(input, AbortSignal.abort()), "CANCELLED");
  failed(await repair(input, controller.signal), "CANCELLED");
});
