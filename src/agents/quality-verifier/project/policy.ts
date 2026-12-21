import { isDeepStrictEqual } from "node:util";
import type { RepairCandidate, RunContext, TaskAttempt } from "../../../types.js";
import { sha256 } from "../../code-repair/workspace.js";

// The host supplies independently established identities, not a repair summary or a checkout path.
export type ProjectTarget = Pick<RunContext, "repository" | "baseCommit" | "workflowRunId"> & TaskAttempt &
  Pick<RepairCandidate, "patchRef"> & {
    readonly baselineDigest: string;
    readonly candidateDigest: string;
  };

export interface HostPolicy {
  readonly environmentDigest: string;
  readonly dependencyDigest: string;
  readonly definitionsDigest: string;
  readonly testIds: readonly string[];
  readonly timeoutMs: number;
}

// Only the trusted runner may map these versioned identifiers to tools. No command or argv input.
const checks = Object.freeze({ compilation: "backend-tsc-no-emit-v1", regression: "backend-node-test-v1" });
export type ProjectBinding = ProjectTarget & Pick<HostPolicy, "environmentDigest" | "dependencyDigest" | "definitionsDigest"> & {
  readonly policyDigest: string;
  readonly checks: typeof checks;
};

export function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

// Preserve the original UTF-16 code-unit order for canonical hex digests, independent of locale.
export function compareDigests(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function uniqueDigests(values: unknown): values is string[] {
  return Array.isArray(values) && values.length <= 10_000 && new Set(values).size === values.length &&
    Array.from(values).every(isDigest);
}

export function prepareComparison(target: ProjectTarget, policy: HostPolicy) {
  const { repository, baseCommit, workflowRunId, taskId, retryCount, patchRef, baselineDigest, candidateDigest } = target;
  const identity = { repository, baseCommit, workflowRunId, taskId, retryCount, patchRef, baselineDigest, candidateDigest };
  if (!isDeepStrictEqual(target, identity) || typeof repository !== "string" || repository.length > 256 ||
      !/^[\w.-]+(?:\/[\w.-]+)?$/.test(repository) || repository.split("/").some(part => /^\.{1,2}$/.test(part)) ||
      typeof baseCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseCommit) ||
      typeof workflowRunId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(workflowRunId) ||
      /^(con|nul|prn|aux|com\d|lpt\d)$/.test(workflowRunId) ||
      typeof taskId !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(taskId) ||
      !Number.isSafeInteger(retryCount) || retryCount < 0 || retryCount > 1_000_000 ||
      typeof patchRef !== "string" || !/^patch:sha256:[a-f0-9]{64}$/.test(patchRef) ||
      !isDigest(baselineDigest) || !isDigest(candidateDigest) || baselineDigest === candidateDigest) {
    throw new TypeError("Invalid project verification identity.");
  }

  const { environmentDigest, dependencyDigest, definitionsDigest, testIds, timeoutMs } = policy;
  if (!isDeepStrictEqual(policy, { environmentDigest, dependencyDigest, definitionsDigest, testIds, timeoutMs }) ||
      !isDigest(environmentDigest)) throw new TypeError("Invalid trusted project policy.");
  const { policyDigest, inventory } = prepareCheckPolicy({ dependencyDigest, definitionsDigest, testIds, timeoutMs });
  const binding: ProjectBinding = Object.freeze({ ...identity, environmentDigest, dependencyDigest, definitionsDigest,
    checks, policyDigest });
  return { binding, inventory, timeoutMs };
}

// D2 can pin the very same check policy before there is an image or an execution pair.
export function prepareCheckPolicy({ dependencyDigest, definitionsDigest, testIds, timeoutMs }: Omit<HostPolicy, "environmentDigest">) {
  if (!isDigest(dependencyDigest) || !isDigest(definitionsDigest) ||
      !uniqueDigests(testIds) || !testIds.length || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new TypeError("Invalid trusted project policy.");
  }
  const inventory = Object.freeze([...testIds].sort(compareDigests));
  const policyDigest = sha256(JSON.stringify(["clean-pair-v1", checks, dependencyDigest, definitionsDigest, inventory, timeoutMs]));
  return { checks, policyDigest, inventory };
}
