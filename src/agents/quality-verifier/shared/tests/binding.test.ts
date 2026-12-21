import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import { bindSourcePair, validateSourceBinding } from "../binding.js";
import { attempt, baselineDigest, candidateDigest, inventory, tree } from "./fixtures.js";

test("published one-line patch binds independently measured manifests, not profile-specific tree hashes", () => {
  const result = bindSourcePair(attempt, inventory, tree().reverse(), tree(2));
  assert.deepEqual(result, { kind: "source-binding/v1", ...attempt, baselineManifestDigest: baselineDigest,
    candidateManifestDigest: candidateDigest, digest: "e21ce627e3db08c7cba5d286c7d76805420bc032dc8b9ede33c80bd0d051adde" });
  assert.ok(Object.isFrozen(result));
  const restored = JSON.parse(JSON.stringify(result));
  assert.deepEqual(validateSourceBinding(attempt, [...inventory].reverse(), tree(), tree(2), restored), result);
});

test("a new retry has its own valid patch and binding but the same source identities", () => {
  const original = bindSourcePair(attempt, inventory, tree(), tree(2));
  const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n" +
    "-export const x = 1;\n+export const x = 2;\n";
  const ref = sha256(JSON.stringify([attempt.workflowRunId, attempt.taskId, 1, attempt.baseCommit,
    sha256(tree()[1].bytes), patch]));
  const next = { ...attempt, retryCount: 1, patchRef: `patch:sha256:${ref}` };
  const retried = bindSourcePair(next, inventory, tree(), tree(2));
  assert.equal(retried.baselineManifestDigest, original.baselineManifestDigest);
  assert.equal(retried.candidateManifestDigest, original.candidateManifestDigest);
  assert.notEqual(retried.digest, original.digest);
  assert.throws(() => validateSourceBinding(next, inventory, tree(), tree(2), original));
  assert.throws(() => validateSourceBinding(attempt, inventory, tree(), tree(2), retried));
});

test("the attempt, path, repository and reviewed policy cannot be substituted", () => {
  const result = bindSourcePair(attempt, inventory, tree(), tree(2));
  for (const change of [{ repository: "other/repo" }, { workflowRunId: "other" }, { taskId: "20000000-0000-8000-8000-000000000002" as const },
    { baseCommit: "2".repeat(40) }, { retryCount: 1 }, { filePath: "src/z.txt" }, { policyDigest: sha256("other") },
    { patchRef: `patch:sha256:${sha256("wrong")}` }]) {
    assert.throws(() => validateSourceBinding({ ...attempt, ...change }, inventory, tree(), tree(2), result));
    assert.throws(() => validateSourceBinding(attempt, inventory, tree(), tree(2), { ...result, ...change }));
  }
  for (const change of [{ digest: candidateDigest }, { verified: true }, { baselineManifestDigest: candidateDigest },
    { candidateManifestDigest: baselineDigest }]) {
    assert.throws(() => validateSourceBinding(attempt, inventory, tree(), tree(2), { ...result, ...change }));
  }
});

test("reject malformed identity fields, preview artifacts and unexpected authority", () => {
  for (const change of [{ repository: "../repo" }, { workflowRunId: "CON" }, { baseCommit: "8898fb2" }, { taskId: "bad-task-id-for-test" as const },
    { retryCount: -1 }, { retryCount: 0.5 }, { patchRef: `preview:sha256:${baselineDigest}` },
    { policyDigest: "latest" }, { authorized: true }]) {
    assert.throws(() => bindSourcePair({ ...attempt, ...change }, inventory, tree(), tree(2)));
  }
});

test("reject no change, reversed phases, unrelated changes and a different patch at the right path", () => {
  const extra = tree(2);
  extra[0].bytes = Buffer.from("unrelated");
  for (const candidate of [tree(), tree(3), extra, tree(2).slice(1)]) {
    assert.throws(() => bindSourcePair(attempt, inventory, tree(), candidate));
  }
  assert.throws(() => bindSourcePair(attempt, inventory, tree(2), tree()));
});
