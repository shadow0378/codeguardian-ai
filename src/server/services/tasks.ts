import { isDeepStrictEqual } from "node:util";
import { checkPath } from "../../agents/code-repair/workspace.js";
import { attemptKey, type Records } from "../../agents/morning-report/checkpoint.js";
import type { ExecutionError, TaskAttempt } from "../../types.js";
import { checks, type Problem, type TasksResponse } from "../contracts.js";
import { requireData } from "../errors.js";

// Only stable application codes; even a syntactically valid arbitrary string may contain private data.
const codes = new Set([
  "UNAUTHORIZED", "FORBIDDEN", "RATE_LIMITED", "UNAVAILABLE", "HTTP_ERROR", "CONFIGURATION", "TIMEOUT",
  "INVALID_RESPONSE", "NETWORK", "BRANCH_NOT_FOUND", "ANALYSIS_CHANGED", "RESULT_LIMIT", "STALE_ANALYSIS",
  "OMEGA_TOOL_FAILED", "REVISION_UNVERIFIED", "SCAN_FAILED", "PLANNING_FAILED", "AUTHORIZATION_REQUIRED",
  "MISSING_EVIDENCE", "SENSITIVE_FINDING", "INVALID_PLAN", "INVALID_ARTIFACT", "CANCELLED", "STAGE_FAILED",
  "FILE_NOT_FOUND", "WORKSPACE_BUSY", "UNSAFE_WORKSPACE", "INVALID_INPUT", "ATTEMPT_CONFLICT", "UNAUTHORISED_TASK",
  "RETRY_LIMIT", "BUSY", "RETRY_NOT_ALLOWED", "DIFF_UNAVAILABLE", "UNSUPPORTED_TASK", "NO_MATCH", "AMBIGUOUS_REPAIR",
  "INVALID_PATH", "PROTECTED_PATH", "UNSUPPORTED_FILE", "FILE_TOO_LARGE", "STALE_SOURCE", "BINARY_FILE",
  "SENSITIVE_SOURCE", "BASELINE_FAILURE", "REGRESSION", "CHECK_UNAVAILABLE", "INVALID_FORMATTING", "INVALID_CANDIDATE",
  "UNSAFE_PATH", "UNAUTHORISED_FILE", "INVALID_PATCH", "MISSING_PATCH", "UNEXPECTED_CHANGE", "UNSAFE_SOURCE",
  "REPORT_FAILED", "EVIDENCE_MISMATCH"
]);
const objectives = new Set(["Trim trailing whitespace", "Remove redundant empty TypeScript statement", "Fix documentation typo"]);

export function problem({ code, retryable }: ExecutionError): Problem {
  requireData(typeof code === "string" && typeof retryable === "boolean");
  return { code: codes.has(code) ? code : "UNCLASSIFIED", retryable };
}

export function location(path: string) {
  try {
    checkPath(path);
    return path;
  } catch {
    return null;
  }
}

export function attempt({ taskId, retryCount }: TaskAttempt): TaskAttempt {
  return { taskId, retryCount };
}

function checkAttempts<T extends TaskAttempt>(rows: readonly T[], index: Map<string, T>) {
  for (const row of rows) requireData(isDeepStrictEqual(index.get(attemptKey(row)), row));
}

export function taskList({ checkpoint, repairs, verifications }: Records): TasksResponse {
  // Records.conflicts also includes legitimate failed attempts; only disagreeing replays are ambiguous here.
  checkAttempts(checkpoint.repairs, repairs);
  checkAttempts(checkpoint.verifications, verifications);
  const tasks = checkpoint.tasks.map(task => {
    const key = attemptKey(task);
    const verification = verifications.get(key);
    const { issue, objective, status, maxRetries, createdAt, updatedAt, error } = task;
    const filePath = location(issue.filePath);
    return {
      ...attempt(task), status, maxRetries, createdAt, updatedAt, error: error ? problem(error) : null,
      issue: { issueId: issue.issueId, severity: issue.severity, detectedAt: issue.detectedAt,
        filePath, line: filePath ? issue.line ?? null : null },
      objective: objectives.has(objective) ? objective : null,
      repairStatus: repairs.get(key)?.outcome.status ?? null,
      verification: verification ? { status: verification.outcome.status,
        checks: verification.checks.map(check => {
          const name = checks.find(value => value === check.name);
          requireData(name);
          return { name, status: check.status };
        }) } : null
    };
  });
  return { workflowRunId: checkpoint.run.workflowRunId, tasks };
}
