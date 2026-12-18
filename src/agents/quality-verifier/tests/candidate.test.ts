import assert from "node:assert/strict";
import test from "node:test";
import { sample, snapshot, taskInput } from "../../code-repair/tests/fixtures.js";
import { createQualityVerifier } from "../index.js";
import { altered, check, failed, handoff } from "./fixtures.js";

test("rejects any change to repository, workflow, revision or task identity before reading", async () => {
  const { input, options } = await handoff();
  const { run, task } = input;
  let reads = 0;
  const verify = createQualityVerifier({ ...options, workspace: { ...options.workspace, async read() {
    reads++;
    return Buffer.from(sample);
  } } });
  for (const changed of [
    { run: { ...run, repository: "other/project" } }, { run: { ...run, workflowId: "other" } },
    { run: { ...run, workflowRunId: "other" } }, { run: { ...run, traceId: "other" } },
    { run: { ...run, baseCommit: "different" } }, { task: { ...task, taskId: task.issue.issueId } },
    { task: { ...task, retryCount: 1 } }, { task: { ...task, objective: "Trim trailing whitespace" } },
    { task: { ...task, issue: { ...task.issue, filePath: "different.md" } } }
  ]) failed(await verify({ ...input, ...changed }), "UNAUTHORISED_TASK");
  assert.equal(reads, 0);
});

test("missing, modified and preview candidates do not reach a resolver", async () => {
  const { input, options } = await handoff();
  let calls = 0;
  const verify = createQualityVerifier({ ...options, resolvePatch: () => { calls++; return undefined; } });
  const { change, ...without } = input;
  failed(await verify(JSON.parse(JSON.stringify(without))), "INVALID_CANDIDATE");
  for (const modified of [
    { summary: "untrusted message" }, { commitRef: input.run.baseCommit }, { patchRef: "malformed" },
    { patchRef: change.patchRef.replace("patch:", "preview:") }, { changedFiles: ["other.md"] }
  ]) failed(await verify({ ...input, change: { ...change, ...modified } }), "INVALID_CANDIDATE");
  assert.equal(calls, 0);
});

test("even a recorded candidate cannot name extra or unauthorised files", async () => {
  const { input, options } = await handoff();
  for (const changedFiles of [[], ["other.md"], [input.task.issue.filePath, ".env"], ["../guide.md"]]) {
    const change = { ...input.change, changedFiles };
    const verify = createQualityVerifier({ ...options, candidate: change });
    failed(await verify({ ...input, change }), "UNAUTHORISED_FILE");
  }
});

test("recovery needs original bytes, not just a stored reference or a successful past result", async () => {
  const { input, options, patch } = await handoff();
  const verify = createQualityVerifier(options);
  assert.equal((await verify(input)).outcome.status, "succeeded");
  failed(await createQualityVerifier({ ...options, resolvePatch: () => undefined })(input), "MISSING_PATCH");
  failed(await createQualityVerifier({ ...options, resolvePatch: () => patch + "extra" })(input), "INVALID_PATCH");
  const workspace = { ...options.workspace, async read() { return Buffer.from("Human edit"); } };
  failed(await createQualityVerifier({ ...options, workspace })(input), "STALE_SOURCE");
  const restored = await createQualityVerifier({ ...options, resolvePatch: () => patch })(structuredClone(input));
  assert.equal(restored.outcome.status, "succeeded");
  assert.equal(restored.patchRef, input.change.patchRef);
});

for (const [name, mutate] of [
  ["file header", (patch: string) => patch.replace("+++ b/docs/guide.md", "+++ b/other.md")],
  ["old context", (patch: string) => patch.replace("-See teh", "-See old")],
  ["hunk counts", (patch: string) => patch.replace("+1,1", "+1,2")],
  ["another file", (patch: string) => patch + "diff --git a/x b/x\n"]
] as const) {
  test(`rejects a recomputed digest with invalid ${name}`, async () => {
    const { input, options } = altered("See the guide.\r\n", mutate);
    failed(await createQualityVerifier(options)(input), "INVALID_PATCH");
  });
}

test("a correctly hashed but unrelated edit fails independent expected-change validation", async () => {
  const { input, options } = altered("Delete the guide.\r\n");
  const result = await createQualityVerifier(options)(input);
  failed(result, "UNEXPECTED_CHANGE");
  assert.equal(check(result, "patch-integrity").status, "passed");
  assert.equal(check(result, "automated-tests").status, "skipped");
});

test("a correct typo fix that silently converts CRLF to LF is rejected", async () => {
  const { input, options } = altered("See the guide.\n");
  const result = await createQualityVerifier(options)(input);
  failed(result, "INVALID_FORMATTING");
  assert.equal(check(result, "formatting").status, "failed");
});

for (const [objective, before, expected] of [
  ['Replace "old name" with "new name"', "The old name", "The new name"],
  ['Replace "cat" with "dog"', "A cat in a catalog.", "A dog in a catalog."],
  ["Trim trailing whitespace", "First  \nSecond \nThird\n", "First  \nSecond\nThird\n"],
  ["Fix typo", "```\nteh\n```\nSee teh guide.\n", "```\nteh\n```\nSee the guide.\n"]
]) {
  test(`preserves exact content for ${objective} including surrounding lines and EOF`, async () => {
    const request = taskInput("guide.md", objective);
    const { input, options } = await handoff(snapshot(request, before), [file => file.text === expected]);
    const result = await createQualityVerifier(options)(input);
    assert.equal(result.outcome.status, "succeeded", JSON.stringify(result));
  });
}
