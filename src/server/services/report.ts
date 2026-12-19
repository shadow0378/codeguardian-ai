import { isDeepStrictEqual } from "node:util";
import type { Records } from "../../agents/morning-report/checkpoint.js";
import type { MorningDashboard } from "../../agents/morning-report/index.js";
import type { ReportMetrics, ReportResponse } from "../contracts.js";
import { requireData } from "../errors.js";
import { attempt, location, problem } from "./tasks.js";

// Never pass through free-form report text. Match the generator's exact templates with
// values from the validated checkpoint, not paths or retry budgets supplied by the draft.
function recommendations({ checkpoint }: Records, metrics: ReportMetrics) {
  const allowed = new Set<string>();
  if (metrics.unplanned) allowed.add(`Review ${metrics.unplanned} recorded finding(s) without a task.`);
  if (checkpoint.phase !== "finished") allowed.add("Review the incomplete workflow and its next step before resuming.");
  if (metrics.recordedErrors) allowed.add("Review run-level errors and confirm the scan revision before proceeding.");
  for (const task of checkpoint.tasks) {
    const path = location(task.issue.filePath);
    if (!path) continue;
    allowed.add(`Reconcile the latest patch and verification for ${path}.`);
    allowed.add(`Resolve the outstanding prerequisite for ${path}.`);
    allowed.add(`Review skipped work for ${path}.`);
    allowed.add(`Investigate ${path} before another attempt.`);
    allowed.add(`Resume outstanding work for ${path}.`);
    if (task.retryCount < task.maxRetries) {
      allowed.add(`Consider retrying ${path} (${task.retryCount}/${task.maxRetries} retries used).`);
    }
  }
  return allowed;
}

function savedMetrics(records: Records, { report, metrics }: MorningDashboard): ReportMetrics {
  const { checkpoint, repairs, verifications, timeline } = records;
  const { issues, tasks, createdAt, run } = checkpoint;
  const { findings, unplanned, verified, unresolved, repairAttempts, verificationAttempts,
    taskRetries, retryEvents, recordedErrors, elapsedToCheckpointMs } = metrics;
  const found = new Set(issues.map(issue => issue.issueId));
  const planned = new Set(tasks.map(task => task.issue.issueId));
  const elapsed = Date.parse(createdAt) - Date.parse(run.startedAt);
  requireData(findings === found.size && unplanned === [...found].filter(id => !planned.has(id)).length &&
    metrics.tasks === tasks.length && verified === report.verified.length && unresolved === report.unresolved.length &&
    verified + unresolved === tasks.length && recordedErrors === report.errors.length &&
    repairAttempts === repairs.size && verificationAttempts === verifications.size &&
    taskRetries === tasks.reduce((total, task) => total + task.retryCount, 0) &&
    retryEvents === timeline.filter(event => event.status === "retrying").length &&
    elapsedToCheckpointMs === (elapsed >= 0 ? elapsed : null));
  return { findings, unplanned, tasks: metrics.tasks, verified, unresolved, repairAttempts, verificationAttempts,
    taskRetries, retryEvents, recordedErrors, elapsedToCheckpointMs };
}

/** Project the saved dashboard only. No agent, template renderer or fallback to a derived file. */
export function savedReport(records: Records, dashboard: MorningDashboard): ReportResponse {
  const { checkpoint: cp } = records;
  const { report, checkpoint: identity } = dashboard;
  requireData(isDeepStrictEqual(report.run, cp.run) && identity.id === cp.id && identity.createdAt === cp.createdAt &&
    identity.phase === cp.phase && isDeepStrictEqual(identity.nextStep, cp.nextStep));
  requireData(typeof report.summary === "string" && Array.isArray(report.nextSteps) &&
    report.nextSteps.every(text => typeof text === "string"));
  const metrics = savedMetrics(records, dashboard);
  const remaining = new Map(cp.tasks.map(task => [task.taskId, task]));
  for (const row of [...report.verified, ...report.unresolved]) {
    const task = remaining.get(row.taskId);
    requireData(task && task.retryCount === row.retryCount);
    remaining.delete(row.taskId);
  }
  const prefix = cp.phase === "finished" ? "Finished" : "Partial";
  const summary = `${prefix} checkpoint: ${metrics.verified} verified repairs, ${metrics.unresolved} unresolved tasks, ${metrics.recordedErrors} recorded errors.`;
  const allowed = recommendations(records, metrics);
  return { workflowRunId: cp.run.workflowRunId, generatedAt: report.generatedAt, metrics,
    summary: summary === report.summary ? summary : null,
    verified: report.verified.map(attempt), unresolved: report.unresolved.map(attempt), errors: report.errors.map(problem),
    nextSteps: report.nextSteps.map(text => allowed.has(text) ? text : null) };
}
