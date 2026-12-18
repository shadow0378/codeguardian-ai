import type { AgentName, ExecutionError, MaintenanceTask, MorningReport, TaskAttempt, VerificationResult } from "../../types.js";
import { attemptKey, type Records } from "./checkpoint.js";

// The report never needs raw tool output, log messages or verification details.
// Keep display fields bounded and remove credential-bearing values before either renderer sees them.
export function display(value: string): string {
  if (/-----BEGIN |(?:password|secret|token|api[_-]?key|authorization)\s*[:=]|\bBearer\s|:\/\/[^\s/]+@|\b(?:gh[pousr]_|github_pat_|squ_|sqp_|sqa_|sk-)[\w-]+/i.test(value)) return "[redacted]";
  return value.replace(/[\p{Cc}\u2028\u2029]/gu, " ").slice(0, 512);
}

const required = ["identity", "file-scope", "base-snapshot", "patch-integrity", "expected-change", "formatting", "automated-tests", "regression"];

function passed(result: VerificationResult, path: string): boolean {
  if (result.outcome.status !== "succeeded") return false;
  const names = new Set<string>();
  for (const check of result.checks) {
    if (names.has(check.name) || check.status === "failed") return false;
    names.add(check.name);
    if (check.status === "skipped") {
      if (required.includes(check.name)) return false;
      try {
        if (JSON.parse(check.details ?? "{}")?.required !== false) return false;
      } catch { return false; }
    }
  }
  if (/\.ts$/i.test(path) && !result.checks.some(c => c.name === "typescript" && c.status === "passed")) return false;
  return required.every(name => names.has(name));
}

function verifiedChange(task: MaintenanceTask, records: Records) {
  const key = attemptKey(task);
  const repair = records.repairs.get(key);
  const verification = records.verifications.get(key);
  if (task.status !== "succeeded" || records.conflicts.has(task.taskId) || !records.checkpoint.run.baseCommit.trim() ||
      repair?.outcome.status !== "succeeded" || !verification || !passed(verification, task.issue.filePath) ||
      Date.parse(verification.endedAt) < Date.parse(repair.endedAt)) return;
  const change = repair.outcome.change;
  if (!/^patch:sha256:[a-f0-9]{64}$/.test(change.patchRef) || change.patchRef !== verification.patchRef ||
      change.changedFiles.length !== 1 || change.changedFiles[0] !== task.issue.filePath) return;
  return { taskId: task.taskId, retryCount: task.retryCount, patchRef: change.patchRef,
    changedFiles: change.changedFiles.map(display), summary: display(change.summary),
    ...(change.commitRef ? { commitRef: display(change.commitRef) } : {}) };
}

export interface FailureRecord {
  readonly source: AgentName | "task" | "checkpoint";
  readonly taskId?: string;
  readonly retryCount?: number;
  readonly error: ExecutionError;
}

function safeError(error: ExecutionError): ExecutionError {
  const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : "UNCLASSIFIED";
  // Do not embed multiline traces or process output in either channel.
  const message = /[\r\n]|\b(?:stdout|stderr)\b/i.test(error.message) ? "Review the recorded error code." : display(error.message);
  return { code, retryable: error.retryable, message };
}

function failuresFor(records: Records) {
  const failures = new Map<string, FailureRecord>();
  const firstFailure = new Map<string, number>();
  function add(source: FailureRecord["source"], error: ExecutionError, attempt?: TaskAttempt, eventId?: string) {
    const safe = safeError(error);
    const key = `${attempt ? attemptKey(attempt) : eventId ?? source}:${safe.code}`;
    if (attempt && (source === "code-repair" || source === "quality-verifier")) {
      firstFailure.set(attempt.taskId, Math.min(attempt.retryCount, firstFailure.get(attempt.taskId) ?? Infinity));
    }
    if (!failures.has(key)) failures.set(key, { source, error: safe,
      ...(attempt && { taskId: attempt.taskId, retryCount: attempt.retryCount }) });
  }
  for (const item of records.repairs.values()) if (item.outcome.status === "failed") add("code-repair", item.outcome.error, item);
  for (const item of records.verifications.values()) if (item.outcome.status === "failed") add("quality-verifier", item.outcome.error, item);
  for (const event of records.timeline) {
    if (event.error) add(event.step.agent, event.error, "taskId" in event.step ? event.step : undefined, event.eventId);
  }
  for (const task of records.checkpoint.tasks) if (task.error) add("task", task.error, task);
  return { failures, firstFailure, add };
}

export function reconcile(records: Records, generatedAt: string) {
  const { checkpoint, conflicts } = records;
  const { run, phase, tasks, issues } = checkpoint;
  if ([...Object.values(run), checkpoint.id].some(value => display(value) !== value)) {
    throw new TypeError("Unsafe report identity.");
  }
  const verified: MorningReport["verified"][number][] = [];
  const unresolved: MaintenanceTask[] = [];
  const { failures, firstFailure, add } = failuresFor(records);
  const nextSteps = new Set<string>();
  const recovered: { taskId: string; failedAttempt: number; verifiedAttempt: number }[] = [];
  for (const task of tasks) {
    const change = verifiedChange(task, records);
    if (change) {
      verified.push(change);
      const failedAttempt = firstFailure.get(task.taskId);
      if (failedAttempt !== undefined && failedAttempt < task.retryCount) {
        recovered.push({ taskId: task.taskId, failedAttempt, verifiedAttempt: task.retryCount });
      }
      continue;
    }
    const issue = { ...task.issue, description: display(task.issue.description), filePath: display(task.issue.filePath) };
    const retry = `${task.retryCount}/${task.maxRetries}`;
    const last = records.verifications.get(attemptKey(task)) ?? records.repairs.get(attemptKey(task));
    const error = last?.outcome.status === "failed" ? last.outcome.error : task.error;
    const incomplete = task.status === "succeeded" || (conflicts.has(task.taskId) && task.status !== "failed");
    if (incomplete) {
      add("checkpoint", { code: "EVIDENCE_MISMATCH", message: "Missing, stale or inconsistent verification evidence.", retryable: false }, task);
      nextSteps.add(`Reconcile the latest patch and verification for ${issue.filePath}.`);
    } else if (task.status === "waiting") nextSteps.add(`Resolve the outstanding prerequisite for ${issue.filePath}.`);
    else if (task.status === "skipped") nextSteps.add(`Review skipped work for ${issue.filePath}.`);
    else if (error?.retryable && task.retryCount < task.maxRetries) nextSteps.add(`Consider retrying ${issue.filePath} (${retry} retries used).`);
    else if (error || task.status === "failed") nextSteps.add(`Investigate ${issue.filePath} before another attempt.`);
    else nextSteps.add(`Resume outstanding work for ${issue.filePath}.`);
    unresolved.push({ ...task, issue, objective: display(task.objective), ...(error && { error: safeError(error) }) });
  }
  const planned = new Set(tasks.map(t => t.issue.issueId));
  const unplanned = new Set(issues.filter(i => !planned.has(i.issueId)).map(i => i.issueId)).size;
  if (unplanned) nextSteps.add(`Review ${unplanned} recorded finding(s) without a task.`);
  if (phase !== "finished") nextSteps.add("Review the incomplete workflow and its next step before resuming.");
  if ([...failures.values()].some(f => !f.taskId)) nextSteps.add("Review run-level errors and confirm the scan revision before proceeding.");
  const summary = `${phase === "finished" ? "Finished" : "Partial"} checkpoint: ${verified.length} verified repairs, ${unresolved.length} unresolved tasks, ${failures.size} recorded errors.`;
  const report: MorningReport = { run, generatedAt, summary, verified, unresolved,
    errors: [...failures.values()].map(f => f.error), nextSteps: [...nextSteps] };
  return { report, failures: [...failures.values()], recovered, unplanned };
}
