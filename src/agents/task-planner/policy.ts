import type { UUID } from "node:crypto";
import type { MaintenanceTask, RepositoryIssue, RunContext } from "../../types.js";
import { checkPath, RepairFailure, sha256 } from "../code-repair/workspace.js";

// Only whole, known diagnostics can select an objective. Never extract replacement text or code.
const whitespace = new Set([
  "Trim trailing whitespace", "Remove trailing whitespace", "Remove the trailing whitespace on this line"
]);
const emptyStatement = new Set([
  "Remove redundant empty statement", "Remove redundant empty TypeScript statement", "Remove this empty statement"
]);
const typo = new Set(["Fix documentation typo", "Maintenance finding: Fix documentation typo"]);

export interface Candidate {
  readonly issue: RepositoryIssue;
  readonly file: string;
  readonly objective: string;
  readonly risk: number;
  readonly scope: number;
}

export const reasons = {
  PLANNED: "Verified, line-specific repair candidate. Independent workspace authorisation is still required.",
  UNVERIFIED: "No verified scanner revision. Retain for reporting only.",
  STALE: "Scanner evidence does not match this run, repository or base commit.",
  UNCONFIRMED: "Finding is absent from or inconsistent with the verified scanner evidence.",
  DUPLICATE: "This finding or repair has already been planned or considered.",
  PROTECTED_PATH: "Agent 3 protects this path. Human review required.",
  INVALID_PATH: "No canonical repository-relative repair path.",
  UNSUPPORTED_FILE: "Agent 3 does not support this file type.",
  REVIEW: "High or critical severity requires human review.",
  MISSING_LINE: "A single target line must be identified before repair.",
  UNSUPPORTED: "No safe Agent 3 objective matches this diagnostic and file type.",
  FILE_CONFLICT: "Reassess this file after the blocking task and a new scan."
} as const;

export type DecisionCode = keyof typeof reasons;

export function classify(issue: RepositoryIssue, rule: string | undefined, trustedLegacyDiagnostics = false): Candidate | DecisionCode {
  try {
    checkPath(issue.filePath);
  } catch (error) {
    if (error instanceof RepairFailure && (error.code === "INVALID_PATH" ||
        error.code === "PROTECTED_PATH" || error.code === "UNSUPPORTED_FILE")) return error.code;
    throw error;
  }
  if (issue.severity === "high" || issue.severity === "critical") return "REVIEW";
  if (issue.line === undefined) return "MISSING_LINE";

  // Case aliases must share one reservation on Windows. Plain text has the smallest scope.
  const file = issue.filePath.toLowerCase();
  const scope = file.endsWith(".ts") ? 2 : file.endsWith(".md") ? 1 : 0;
  // Sonar rule IDs select candidates, never edits. Agent 3 must still match the precise AST site.
  // Only the explicit legacy adapter may consider text, and never when a rule was supplied.
  const diagnostic = rule === undefined && trustedLegacyDiagnostics ? issue.description.trim().replace(/\.$/, "") : "";
  const base = { issue, file, scope };
  if ((scope === 2 && rule === "typescript:S1131") || whitespace.has(diagnostic)) {
    return { ...base, objective: "Trim trailing whitespace", risk: 0 };
  }
  if (scope === 2 && (rule === "typescript:S1116" || emptyStatement.has(diagnostic))) {
    return { ...base, objective: "Remove redundant empty TypeScript statement", risk: 2 };
  }
  if (scope !== 2 && typo.has(diagnostic)) return { ...base, objective: "Fix documentation typo", risk: 1 };
  return "UNSUPPORTED";
}

/** Canonical tie order, independent of scanner pagination and host locale. */
export function compareLocation(a: Candidate, b: Candidate): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  const line = a.issue.line! - b.issue.line!;
  if (line || a.issue.issueId === b.issue.issueId) return line;
  return a.issue.issueId < b.issue.issueId ? -1 : 1;
}

// UUIDv8, like the scanner. Equivalent diagnostics at one location identify the same repair.
function taskId(run: RunContext, candidate: Candidate): UUID {
  const hash = sha256(JSON.stringify([
    "task-planner", run.workflowId, run.workflowRunId, run.repository, run.baseCommit.toLowerCase(),
    candidate.file, candidate.issue.line, candidate.objective
  ]));
  const variant = (8 | (parseInt(hash[16], 16) & 3)).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function makeTask(run: RunContext, candidate: Candidate): MaintenanceTask {
  return {
    taskId: taskId(run, candidate), issue: candidate.issue, objective: candidate.objective,
    status: "pending", retryCount: 0, maxRetries: 2, createdAt: run.startedAt, updatedAt: run.startedAt
  };
}
