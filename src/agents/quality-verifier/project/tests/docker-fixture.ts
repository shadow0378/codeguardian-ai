import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import type { TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { unifiedDiff } from "@future-agi/omega-core";
import { authorizeRevision, scanBinding, type RevisionHost } from "../../../../workflow/authorization.js";
import { fixture } from "../../../../workflow/tests/fixtures.js";
import { after, before, finding, objects, path, reviewedInput, target } from "../../../../workflow/tests/revision-fixture.js";
import { sha256 } from "../../../code-repair/workspace.js";
import { classify, makeTask } from "../../../task-planner/policy.js";
import type { DockerProjectHost } from "../docker.js";
import { dockerSuiteHash, type VerificationImage } from "../docker-profile.js";

export const original = `export ${before}`;
export const edited = `export ${after}`;
export const mockImage = { imageId: `sha256:${sha256("mock image")}`, dependencyDigest: sha256("mock lock"),
  definitionsDigest: sha256("mock definitions") };

// Synthetic operator: the approved input and patch are fixed independently of
// the request. Use the original Phase 7C Git object builder, not a checkout.
export async function dockerFixture(t: TestContext, image: VerificationImage = mockImage) {
  const git = await objects(t, original);
  const { root } = await fixture(t);
  const run = { ...reviewedInput().run, baseCommit: git.commit.id };
  const planned = classify(finding.issue, finding.rule);
  if (typeof planned === "string") throw new Error("Invalid test fixture.");
  const task = makeTask(run, planned);
  const input = { run, task };
  const baseHash = sha256(original);
  const patch = unifiedDiff(path, original, edited) + "\n";
  const digest = sha256(JSON.stringify([run.workflowRunId, task.taskId, task.retryCount, run.baseCommit, baseHash, patch]));
  const change = { patchRef: `patch:sha256:${digest}`, changedFiles: [path], summary: "Qualify the reviewed call." };
  const policy = { suiteHash: dockerSuiteHash(image), requireSonar: false };
  const evidence = { run, verification: "verified" as const, revision: run.baseCommit, branch: target.branch,
    analyzedAt: run.startedAt, findings: [finding] };
  const scanHash = scanBinding(input, evidence);
  assert.ok(scanHash);
  const revision: RevisionHost = {
    objectRoot: git.root, policy, repository: target.repository,
    tests: [file => file.path === path && [original, edited].includes(file.text)],
    async approve(request) {
      if (!isDeepStrictEqual(request.input, input) ||
          (request.stage === "verify" && !isDeepStrictEqual(request.candidate, change))) return;
      return { ...request, approved: true, evidence, baseHash, policy, expiresAt: Date.now() + 60_000 };
    }
  };
  const repair = await authorizeRevision(revision, input, target.branch, scanHash, undefined, new AbortController().signal);
  assert.ok(repair);
  const host: DockerProjectHost = { revision, image, scanHash, branch: target.branch, runRoot: await realpath(root),
    artifact: { filePath: path, baseHash, requireSonar: false, patchRef: change.patchRef, taskId: task.taskId,
      retryCount: task.retryCount, bindingHash: repair.bindingHash },
    resolvePatch: ref => ref === change.patchRef ? patch : undefined };
  return { input: structuredClone({ ...input, change }), host, git, patch };
}
