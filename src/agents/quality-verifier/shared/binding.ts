import { isDeepStrictEqual } from "node:util";
import { unifiedDiff } from "@future-agi/omega-core";
import { decodeSnapshot, sha256 } from "../../code-repair/workspace.js";
import { isDigest, type ProjectBinding } from "../project/policy.js";
import { createSourceManifest, type SourceFile } from "./manifest.js";

// Explicit projection: neither project/profile-specific tree hashes nor execution authority belong here.
export type SourceAttempt = Pick<ProjectBinding, "repository" | "baseCommit" | "workflowRunId" | "taskId" |
  "retryCount" | "patchRef" | "policyDigest"> & { readonly filePath: string };

export type SourceBinding = SourceAttempt & {
  readonly kind: "source-binding/v1";
  readonly baselineManifestDigest: string;
  readonly candidateManifestDigest: string;
  readonly digest: string;
};

function checkedAttempt(input: SourceAttempt): SourceAttempt {
  const { repository, baseCommit, workflowRunId, taskId, retryCount, filePath, patchRef, policyDigest } = input;
  const attempt = { repository, baseCommit, workflowRunId, taskId, retryCount, filePath, patchRef, policyDigest };
  if (!isDeepStrictEqual(input, attempt) || typeof repository !== "string" || repository.length > 256 ||
      !/^[\w.-]+(?:\/[\w.-]+)?$/.test(repository) || repository.split("/").some(part => /^\.{1,2}$/.test(part)) ||
      typeof baseCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseCommit) ||
      typeof workflowRunId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(workflowRunId) ||
      /^(con|nul|prn|aux|com\d|lpt\d)$/.test(workflowRunId) ||
      typeof taskId !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(taskId) ||
      !Number.isSafeInteger(retryCount) || retryCount < 0 || retryCount > 1_000_000 ||
      typeof filePath !== "string" || typeof patchRef !== "string" || !/^patch:sha256:[a-f0-9]{64}$/.test(patchRef) ||
      !isDigest(policyDigest)) throw new TypeError("Invalid source attempt.");
  return attempt;
}

function sourceText(files: readonly SourceFile[], path: string, digest: string) {
  const file = files.find(entry => entry.path === path);
  if (!file) throw new TypeError("Missing source for patch comparison.");
  return decodeSnapshot(new Uint8Array(file.bytes), digest);
}

/** Measure both trees and check the existing PatchStore identity, not edit semantics or authorization. */
export function bindSourcePair(input: SourceAttempt, inventory: readonly string[],
                               baseline: readonly SourceFile[], candidate: readonly SourceFile[]): SourceBinding {
  const attempt = checkedAttempt(input);
  const { repository, baseCommit, workflowRunId, taskId, retryCount, filePath, patchRef, policyDigest } = attempt;
  const before = createSourceManifest(inventory, baseline);
  const after = createSourceManifest(inventory, candidate);
  const changed = before.files.filter((file, index) => file.digest !== after.files[index].digest);
  if (changed.length !== 1 || changed[0].path !== filePath) throw new TypeError("Expected only the reviewed source edit.");

  const original = changed[0];
  const edited = after.files.find(file => file.path === filePath)!;
  const diff = unifiedDiff(filePath, sourceText(baseline, filePath, original.digest), sourceText(candidate, filePath, edited.digest));
  const patch = `${diff}\n`;
  const artifact = sha256(JSON.stringify([workflowRunId, taskId, retryCount, baseCommit, original.digest, patch]));
  if (!diff || Buffer.byteLength(patch) > 512 * 1024 || patchRef !== `patch:sha256:${artifact}`) {
    throw new TypeError("Source difference does not match the repair artifact.");
  }

  const kind = "source-binding/v1";
  const digest = sha256(JSON.stringify([kind, repository, baseCommit, workflowRunId, taskId, retryCount,
    filePath, patchRef, policyDigest, before.digest, after.digest]));
  return Object.freeze({ kind, ...attempt, baselineManifestDigest: before.digest, candidateManifestDigest: after.digest, digest });
}

export function validateSourceBinding(input: SourceAttempt, inventory: readonly string[], baseline: readonly SourceFile[],
                                      candidate: readonly SourceFile[], claim: unknown): SourceBinding {
  const measured = bindSourcePair(input, inventory, baseline, candidate);
  if (!isDeepStrictEqual(measured, claim)) throw new TypeError("Source binding does not match this attempt.");
  return measured;
}
