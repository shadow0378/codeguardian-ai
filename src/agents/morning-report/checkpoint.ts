import { jsonObjectSchema, validateAgainstSchema, type JsonObject } from "@future-agi/omega-core";
import { isDeepStrictEqual } from "node:util";
import type { AgentExecutionEvent, TaskAttempt, WorkflowCheckpoint } from "../../types.js";

const text = { type: "string", maxLength: 4096 };
const id = { ...text, minLength: 1, maxLength: 256, pattern: "\\S" };
const uuid = { type: "string", format: "uuid" };
const time = { type: "string", format: "date-time", pattern: "Z$" };
const count = { type: "integer", minimum: 0, maximum: 1_000_000 };
const list = (items: JsonObject) => ({ type: "array", items, maxItems: 10_000 });
const status = { enum: ["pending", "running", "retrying", "succeeded", "failed", "skipped", "waiting"] };
const error = jsonObjectSchema({ code: id, message: text, retryable: "boolean" });
const issue = jsonObjectSchema({
  issueId: uuid, description: text, severity: { enum: ["low", "medium", "high", "critical"] },
  filePath: { ...text, minLength: 1 }, line: { type: "integer", minimum: 1 }, detectedAt: time
}, { required: ["issueId", "description", "severity", "filePath", "detectedAt"] });
const attempt = { taskId: uuid, retryCount: count };
const timing = { ...attempt, startedAt: time, endedAt: time };
const failure = jsonObjectSchema({ status: { const: "failed" }, error });
const change = jsonObjectSchema({ patchRef: id, changedFiles: list(text), summary: text, commitRef: id },
  { required: ["patchRef", "changedFiles", "summary"] });
const step = { oneOf: [
  jsonObjectSchema({ agent: { enum: ["repository-scanner", "task-planner", "morning-report-generator"] } }),
  jsonObjectSchema({ agent: { enum: ["code-repair", "quality-verifier"] }, ...attempt })
] };

export const checkpointSchema = jsonObjectSchema({
  id, phase: { enum: ["after_superstep", "waiting", "failed", "finished"] }, createdAt: time,
  nextStep: { anyOf: [step, { type: "null" }] },
  run: jsonObjectSchema({ workflowId: id, workflowRunId: id, traceId: id, repository: id, baseCommit: text, startedAt: time }),
  issues: list(issue),
  tasks: list(jsonObjectSchema({ ...attempt, issue, objective: text, status, maxRetries: count, createdAt: time, updatedAt: time, error },
    { required: ["taskId", "retryCount", "issue", "objective", "status", "maxRetries", "createdAt", "updatedAt"] })),
  repairs: list(jsonObjectSchema({ ...timing, outcome: { oneOf: [failure, jsonObjectSchema({ status: { const: "succeeded" }, change })] } })),
  verifications: list(jsonObjectSchema({ ...timing, patchRef: id,
    checks: list(jsonObjectSchema({ name: id, status: { enum: ["passed", "failed", "skipped"] }, details: text },
      { required: ["name", "status"] })), outcome: { oneOf: [failure, jsonObjectSchema({ status: { const: "succeeded" } })] }
  })),
  events: list(jsonObjectSchema({ eventId: uuid, workflowRunId: id, traceId: id, timestamp: time, step, status, message: text, error },
    { required: ["eventId", "workflowRunId", "traceId", "timestamp", "step", "status", "message"] }))
});

export function attemptKey(attempt: TaskAttempt): string {
  return `${attempt.taskId}:${attempt.retryCount}`;
}

function invalid(): never {
  throw new TypeError("Invalid or inconsistent workflow checkpoint.");
}

function isCheckpoint(value: unknown): value is WorkflowCheckpoint {
  return validateAgainstSchema(value, checkpointSchema).valid;
}

// A replayed record is not another attempt. Disagreeing records are never
// resolved by taking whichever happened to arrive last in the array.
function attempts<T extends TaskAttempt & { startedAt: string; endedAt: string }>(
  rows: readonly T[], tasks: Map<string, TaskAttempt>, conflicts: Set<string>
) {
  const index = new Map<string, T>();
  for (const row of rows) {
    const task = tasks.get(row.taskId);
    if (!task || Date.parse(row.endedAt) < Date.parse(row.startedAt)) invalid();
    const key = attemptKey(row);
    const prior = index.get(key);
    if (row.retryCount > task.retryCount || (prior && !isDeepStrictEqual(prior, row))) conflicts.add(row.taskId);
    if (!prior) index.set(key, row);
  }
  return index;
}

export function readCheckpoint(value: unknown) {
  if (!isCheckpoint(value)) invalid();
  const checkpoint = structuredClone(value);
  const { run, tasks, events, nextStep } = checkpoint;
  const byId = new Map(tasks.map(task => [task.taskId, task]));
  if (byId.size !== tasks.length || tasks.some(t => t.retryCount > t.maxRetries)) invalid();
  if (nextStep && "taskId" in nextStep && byId.get(nextStep.taskId)?.retryCount !== nextStep.retryCount) invalid();
  const unique = new Map<string, AgentExecutionEvent>();
  for (const event of events) {
    const { step } = event;
    if (event.workflowRunId !== run.workflowRunId || event.traceId !== run.traceId) invalid();
    if ("taskId" in step && (byId.get(step.taskId)?.retryCount ?? -1) < step.retryCount) invalid();
    if (unique.has(event.eventId) && !isDeepStrictEqual(event, unique.get(event.eventId))) invalid();
    unique.set(event.eventId, event);
  }
  const conflicts = new Set<string>();
  const issues = new Map(checkpoint.issues.map(issue => [issue.issueId, issue]));
  for (const issue of checkpoint.issues) {
    if (!isDeepStrictEqual(issue, issues.get(issue.issueId))) invalid();
  }
  for (const task of tasks) {
    if (!isDeepStrictEqual(task.issue, issues.get(task.issue.issueId))) conflicts.add(task.taskId);
  }
  const repairs = attempts(checkpoint.repairs, byId, conflicts);
  const verifications = attempts(checkpoint.verifications, byId, conflicts);
  const timeline = [...unique.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const event of timeline) {
    const { step } = event;
    if (event.status === "failed" && "taskId" in step && byId.get(step.taskId)?.retryCount === step.retryCount) {
      conflicts.add(step.taskId);
    }
  }
  return { checkpoint, repairs, verifications, conflicts, timeline };
}

export type Records = ReturnType<typeof readCheckpoint>;
