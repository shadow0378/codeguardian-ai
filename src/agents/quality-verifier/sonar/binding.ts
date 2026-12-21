import { checkPath, sha256 } from "../../code-repair/workspace.js";
import { parseIntObjective } from "../../parse-int-policy.js";
import { compareDigests, isDigest, prepareComparison, uniqueDigests } from "../project/policy.js";
import type { MockPlan } from "./evidence.js";

// Only closed JSON records. Reject even non-enumerable extensions and accessor properties.
export function fields(value: unknown, ...names: string[]): boolean {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== names.length) return false;
  return names.every(name => {
    const property = Object.getOwnPropertyDescriptor(value, name);
    return property?.enumerable && "value" in property;
  });
}

export function inventory(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > 10_000 || Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let index = 0; index < value.length; index++) {
    const item = Object.getOwnPropertyDescriptor(value, index);
    if (!item?.enumerable || !isDigest(item.value)) return false;
  }
  return uniqueDigests(value);
}

export function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[\w][\w.:-]{0,199}$/.test(value);
}

export function timestamp(value: unknown): value is string {
  return typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

// Call only on bounded, validated records. Arrays in these records are digest sets.
export function canonicalDigest(value: object): string {
  return sha256(JSON.stringify(value, (_, item: unknown) => {
    if (Array.isArray(item)) return [...item].sort(compareDigests);
    if (item && typeof item === "object") {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => compareDigests(a, b)));
    }
    return item;
  }));
}

function projectIdentity({ organization, project, context }: MockPlan["destination"] | MockPlan["original"]) {
  if (!identifier(organization) || !identifier(project) || !fields(context, "kind", "id") ||
      typeof context.id !== "string") return false;
  if (context.kind === "pullRequest") return /^[1-9]\d{0,15}$/.test(context.id);
  return context.kind === "branch" && /^[\w./-]{1,256}$/.test(context.id) &&
    context.id.split("/").every(part => part && part !== "." && part !== "..");
}

function validOriginal(original: MockPlan["original"]) {
  if (!fields(original, "organization", "project", "context", "analysisId", "analyzedAt", "key", "rule",
    "filePath", "line", "occurrenceDigest") || !projectIdentity(original) || !identifier(original.analysisId) ||
    !timestamp(original.analyzedAt) || !identifier(original.key) || original.rule !== "typescript:S7773" ||
    !isDigest(original.occurrenceDigest) || !Number.isSafeInteger(original.line) || original.line < 1 ||
    typeof original.filePath !== "string" || !/\.ts$/i.test(original.filePath)) return false;
  checkPath(original.filePath);
  return true;
}

function validPlan(plan: MockPlan) {
  if (!fields(plan, "target", "projectPolicy", "projectEvidenceDigest", "original", "objective", "baselineHash",
    "candidateHash", "candidateRevision", "destination", "windowStart", "asOf")) return false;
  const { target, projectPolicy, original, destination, candidateRevision, windowStart, asOf } = plan;
  if (!fields(target, "repository", "baseCommit", "workflowRunId", "taskId", "retryCount", "patchRef",
    "baselineDigest", "candidateDigest") || !fields(projectPolicy, "environmentDigest", "dependencyDigest",
    "definitionsDigest", "testIds", "timeoutMs") || !inventory(projectPolicy.testIds)) return false;
  if (!validOriginal(original) || plan.objective !== parseIntObjective || !isDigest(plan.projectEvidenceDigest) ||
      !isDigest(plan.baselineHash) || !isDigest(plan.candidateHash) || plan.baselineHash === plan.candidateHash) return false;
  if (candidateRevision !== null && (typeof candidateRevision !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(candidateRevision) ||
      typeof target.baseCommit !== "string" || candidateRevision.length !== target.baseCommit.length ||
      candidateRevision.toLowerCase() === target.baseCommit.toLowerCase())) return false;
  if (!fields(destination, "organization", "project", "context", "scopeDigest", "configurationDigest", "scannerDigest") ||
      !projectIdentity(destination) || !isDigest(destination.scopeDigest) || !isDigest(destination.configurationDigest) ||
      !isDigest(destination.scannerDigest)) return false;
  return timestamp(windowStart) && timestamp(asOf) && original.analyzedAt <= windowStart && windowStart < asOf &&
    Date.parse(asOf) - Date.parse(windowStart) <= 3_600_000;
}

/** Reuse the Phase 7D-B input policy, never its mock verdict as production evidence. */
export function prepareMockBinding(plan: MockPlan) {
  try {
    if (!validPlan(plan)) return undefined;
    const { binding } = prepareComparison(plan.target, plan.projectPolicy);
    // The observation clock may advance during polling; the approved window start cannot.
    const { asOf: _clock, projectPolicy: _policy, target: _target, ...scope } = plan;
    return { binding, digest: canonicalDigest({ kind: "mock-sonar-binding/v1", binding, ...scope }) };
  } catch {
    return undefined;
  }
}
