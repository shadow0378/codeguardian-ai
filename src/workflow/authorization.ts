import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RepairCandidate, TaskInput } from "../types.js";
import { sha256 } from "../agents/code-repair/workspace.js";
import { isTaskInput } from "../agents/code-repair/omega.js";
import { matchesParseIntFixture, parseIntObjective } from "../agents/parse-int-policy.js";
import type { TrustedTest } from "../agents/quality-verifier/index.js";
import type { ScanEvidence } from "../agents/repository-scanner/index.js";
import { classify, makeTask } from "../agents/task-planner/policy.js";
import { bounded } from "./limits.js";
import { revisionWorkspace } from "./revision.js";
import type { Grant } from "./types.js";

/** The host owns the immutable test manifest and the mapping to trusted functions. */
export interface RevisionPolicy {
  readonly suiteHash: string;
  readonly requireSonar: boolean;
}

export type RevisionRequest = { readonly challenge: string; readonly input: TaskInput } & (
  | { readonly stage: "repair" }
  | { readonly stage: "verify"; readonly candidate: RepairCandidate }
);

/** One decision per invocation, including verification after process loss. Never a checkpoint field. */
export type RevisionApproval = RevisionRequest & {
  readonly approved: true;
  readonly expiresAt: number;
  readonly evidence: ScanEvidence;
  readonly baseHash: string;
  readonly policy: RevisionPolicy;
};

export interface RevisionHost {
  readonly repository: string;
  readonly objectRoot: string;
  readonly policy: RevisionPolicy;
  readonly tests: readonly TrustedTest[];
  readonly approve: (request: RevisionRequest, signal: AbortSignal) => Promise<RevisionApproval | undefined>;
}

export interface RevisionGrant extends Grant {
  readonly offlineFixtureEvidence: ScanEvidence;
  readonly bindingHash: string;
  readonly expiresAt: number;
  readonly current: () => boolean;
}

// Keep only a comparison digest of the actual scanner record. The independent reviewer
// must supply the same diagnostic; task IDs alone do not include the scanner issue key.
export function scanBinding(input: TaskInput, evidence: ScanEvidence): string | undefined {
  const { run, task } = input;
  if (task.objective !== parseIntObjective || !matchesParseIntFixture(input, evidence)) return;
  const issue = task.issue;
  const finding = evidence.findings.find(row => row.issue.issueId === issue.issueId)!;
  if (!finding.key?.trim() || evidence.findings.some(other => other !== finding &&
      (other.key === finding.key || (other.rule === finding.rule && other.issue.line === issue.line &&
        other.issue.filePath.toLowerCase() === issue.filePath.toLowerCase())))) return;
  const candidate = classify(issue, finding.rule);
  if (typeof candidate === "string" || candidate.objective !== task.objective) return;
  const planned = makeTask(run, candidate);
  if (task.taskId !== planned.taskId || task.maxRetries !== planned.maxRetries || task.createdAt !== planned.createdAt ||
      task.retryCount > planned.maxRetries || task.status !== (task.retryCount ? "retrying" : "pending")) return;
  return sha256(JSON.stringify([run.workflowId, run.workflowRunId, run.traceId, run.startedAt, run.repository,
    run.baseCommit, evidence.revision, evidence.branch, evidence.analyzedAt, finding.key, finding.rule, finding.severity,
    finding.creationDate, finding.updateDate, issue.issueId, issue.description, issue.severity, issue.detectedAt,
    issue.filePath, issue.line, task.taskId, task.objective]));
}

const digest = /^[a-f0-9]{64}$/;

export async function authorizeRevision(host: RevisionHost, input: TaskInput, branch: string, scanHash: string | undefined,
                                        candidate: RepairCandidate | undefined, signal: AbortSignal): Promise<RevisionGrant | undefined> {
  if (!scanHash || !isTaskInput(input) || input.run.repository !== host.repository ||
      input.task.objective !== parseIntObjective) return;
  const { objectRoot, approve } = host;
  const tests = [...host.tests];
  const policy = structuredClone(host.policy);
  if (!tests.length || tests.some(test => typeof test !== "function") || typeof policy.requireSonar !== "boolean" ||
      typeof policy.suiteHash !== "string" || !digest.test(policy.suiteHash)) return;

  const challenge = randomUUID();
  const request: RevisionRequest = candidate ? { challenge, input, stage: "verify", candidate } : { challenge, input, stage: "repair" };
  const decision = await bounded(signal, () => approve(structuredClone(request), signal));
  if (!decision) return;
  const { approved, expiresAt, evidence, baseHash, policy: reviewed, ...scope } = structuredClone(decision);
  const current = () => !signal.aborted && Date.now() < expiresAt;
  if (approved !== true || !isDeepStrictEqual(request, scope) || !Number.isSafeInteger(expiresAt) ||
      !current() || expiresAt > Date.now() + 60_000 || !isDeepStrictEqual(policy, reviewed) ||
      typeof baseHash !== "string" || !digest.test(baseHash) || evidence?.branch !== branch ||
      scanBinding(input, evidence) !== scanHash) return;

  const bindingHash = sha256(JSON.stringify([scanHash, input.task.retryCount, baseHash,
    policy.suiteHash, tests.length, policy.requireSonar]));
  return { workspace: revisionWorkspace(objectRoot, input, baseHash, current), tests, requireSonar: policy.requireSonar,
    offlineFixtureEvidence: evidence, bindingHash, expiresAt, current };
}
