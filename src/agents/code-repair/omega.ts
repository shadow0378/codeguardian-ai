import { jsonObjectSchema, tool, ToolRegistry, validateAgainstSchema, type JsonObject } from "@future-agi/omega-core";
import type { CodeRepairInput, CodeRepairOutput } from "./agent.js";

const id = { type: "string", minLength: 1, maxLength: 256 };
const uuid = { type: "string", format: "uuid" };
const timestamp = { type: "string", format: "date-time", pattern: "Z$" };
const count = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const text = { type: "string", minLength: 1, maxLength: 4096 };
const inputSchema = jsonObjectSchema({
  run: jsonObjectSchema({
    workflowId: id, workflowRunId: id, traceId: id, repository: text, baseCommit: id, startedAt: timestamp
  }),
  task: jsonObjectSchema({
    taskId: uuid, retryCount: count, maxRetries: count, objective: text,
    status: { type: "string", enum: ["pending", "running", "retrying", "waiting", "succeeded", "failed", "skipped"] },
    createdAt: timestamp, updatedAt: timestamp,
    issue: jsonObjectSchema({
      issueId: uuid, description: text, severity: { type: "string", enum: ["low", "medium", "high", "critical"] },
      filePath: text, line: { ...count, minimum: 1 }, detectedAt: timestamp
    }, { required: ["issueId", "description", "severity", "filePath", "detectedAt"] }),
    error: jsonObjectSchema({ code: id, message: text, retryable: "boolean" })
  }, { required: ["taskId", "retryCount", "maxRetries", "objective", "status", "createdAt", "updatedAt", "issue"] })
});

export function isTaskInput(value: unknown): value is CodeRepairInput {
  return validateAgainstSchema(value, inputSchema).valid;
}

type Repair = (input: CodeRepairInput, signal?: AbortSignal) => Promise<CodeRepairOutput>;

export function codeRepairTool(repair: Repair) {
  return tool({
    name: "code_repair",
    description: "Propose a scoped maintenance patch for one authorised snapshot. Does not apply or verify it.",
    inputSchema,
    annotations: { readOnly: true, destructive: false, idempotent: true, risk: "low" },
    // Omega 1.5 validates arguments without callId but passes it to execute.
    async execute({ callId: _callId, ...input }, context): Promise<JsonObject> {
      if (!isTaskInput(input)) throw new Error("Invalid repair input.");
      const result = await repair(input, context.signal);
      // Omega accepts mutable JSON arrays; never expose the cached candidate by reference.
      const { outcome } = result;
      if (outcome.status === "failed") return { ...result, outcome: { ...outcome, error: { ...outcome.error } } };
      const change = { ...outcome.change, changedFiles: [...outcome.change.changedFiles] };
      return { ...result, outcome: { status: outcome.status, change } };
    }
  });
}

export function codeRepairRegistry(repair: Repair): ToolRegistry {
  return new ToolRegistry({ validateInput: true }).register(codeRepairTool(repair));
}
