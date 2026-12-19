import { jsonObjectSchema as object, validateAgainstSchema, type JsonObject } from "@future-agi/omega-core";
import { privateText } from "../workflow/store.js";
import { agents } from "../workflow/types.js";
import { checks, type Responses } from "./contracts.js";
import { requireData } from "./errors.js";

const count = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const utc = { type: "string", format: "date-time", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" };
export const uuid = { type: "string", format: "uuid" };
const text = { type: "string", maxLength: 512 };
const list = (items: JsonObject) => ({ type: "array", items });
const nullable = (schema: JsonObject) => ({ anyOf: [schema, { type: "null" }] });
const runId = { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,79}$" };
const agent = { enum: Object.values(agents) };
const attempt = { taskId: uuid, retryCount: count };
const step = { oneOf: [object({ agent: { enum: [agents.scan, agents.plan, agents.report] } }),
  object({ agent: { enum: [agents.repair, agents.verify] }, ...attempt })] };
const status = { enum: ["pending", "running", "retrying", "succeeded", "failed", "skipped", "waiting"] };
const delivery = { enum: ["disabled", "pending", "sending", "sent", "failed", "uncertain"] };
const problem = object({ code: { type: "string", pattern: "^[A-Z][A-Z0-9_]{0,63}$" }, retryable: "boolean" });
const totals = { findings: count, tasks: count, verified: count, unresolved: count };
const summary = {
  workflowRunId: runId,
  repository: { type: "string", maxLength: 256, pattern: "^[\\w.-]+(?:/[\\w.-]+)?$" },
  branch: { type: "string", maxLength: 256, pattern: "^[\\w.-]+(?:/[\\w.-]+)*$" },
  mode: { enum: ["offline", "live"] }, status: { enum: ["running", "succeeded", "partial", "failed", "cancelled"] },
  stage: { enum: [...Object.keys(agents), "done"] }, startedAt: utc, endedAt: nullable(utc), totals: nullable(object(totals))
};
const outcome = { enum: ["succeeded", "failed"] };
const task = object({
  ...attempt, maxRetries: count, status, createdAt: utc, updatedAt: utc, error: nullable(problem),
  issue: object({ issueId: uuid, severity: { enum: ["low", "medium", "high", "critical"] },
    filePath: nullable(text), line: nullable({ ...count, minimum: 1 }), detectedAt: utc }),
  objective: nullable(text), repairStatus: nullable(outcome),
  verification: nullable(object({ status: outcome, checks: list(object({ name: { enum: [...checks] },
    status: { enum: ["passed", "failed", "skipped"] } })) }))
});
const digest = { oneOf: [
  object({ status: { enum: ["not_found", "uncertain"] }, attempts: { type: "null" }, updatedAt: { type: "null" } }),
  object({ status: { enum: ["in_progress", "accepted", "partial", "failed", "uncertain"] },
    attempts: { ...count, maximum: 3 }, updatedAt: utc })
] };

// jsonObjectSchema requires every declared key and rejects undeclared ones, including nested objects.
const schemas: Record<keyof Responses, JsonObject> = {
  health: object({ status: { const: "ok" }, checkedAt: utc }),
  runs: object({ items: list(object(summary)), nextCursor: nullable(runId) }),
  run: object({ ...summary, workflowId: { const: "codeguardian-night-shift" },
    baseCommit: { type: "string", pattern: "^(?:[A-Fa-f0-9]{40}|[A-Fa-f0-9]{64})$" }, nextStep: nullable(step), delivery }),
  report: object({ workflowRunId: runId, generatedAt: utc, summary: nullable(text),
    metrics: object({ ...totals, unplanned: count, repairAttempts: count, verificationAttempts: count,
      taskRetries: count, retryEvents: count, recordedErrors: count, elapsedToCheckpointMs: nullable(count) }),
    verified: list(object(attempt)), unresolved: list(object(attempt)), errors: list(problem), nextSteps: list(nullable(text)) }),
  agents: object({ workflowRunId: runId, agents: { ...list(object({ agent, events: count, failedEvents: count,
    retryEvents: count, lastStatus: nullable(status), lastAt: nullable(utc) })), minItems: 5, maxItems: 5 } }),
  tasks: object({ workflowRunId: runId, tasks: list(task) }),
  events: object({ workflowRunId: runId, items: list(object({ eventId: uuid, timestamp: utc, step, status,
    error: nullable(problem) })), nextCursor: nullable(uuid) }),
  recovery: object({ workflowRunId: runId, phase: { enum: ["after_superstep", "waiting", "failed", "finished"] },
    checkpointAt: utc, nextStep: nullable(step), workflowResumedAt: list(utc),
    recovery: nullable(object({ recovered: list(object({ taskId: uuid, failedAttempt: count, verifiedAttempt: count })),
      resumptions: list(object({ agent, timestamp: utc, taskId: nullable(uuid) })) })) }),
  "email-status": object({ workflowRunId: runId, delivery, digest })
};

export function checked<K extends keyof Responses>(key: K, body: Responses[K]): Responses[K] {
  requireData(validateAgainstSchema(body, schemas[key]).valid && !privateText(JSON.stringify(body)));
  return body;
}
