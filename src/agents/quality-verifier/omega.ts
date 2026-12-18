import { jsonObjectSchema, tool, ToolRegistry, validateAgainstSchema, type JsonObject } from "@future-agi/omega-core";
import { isTaskInput } from "../code-repair/omega.js";
import type { VerificationOutput } from "./agent.js";
import type { VerificationInput } from "./workspace.js";

const schema = jsonObjectSchema({
  run: { type: "object" }, task: { type: "object" },
  change: jsonObjectSchema({
    patchRef: { type: "string", pattern: "^patch:sha256:[a-f0-9]{64}$" },
    changedFiles: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 1 },
    summary: { type: "string", minLength: 1, maxLength: 4096 }
  })
});

function valid(input: unknown): input is VerificationInput {
  if (!validateAgainstSchema(input, schema).valid) return false;
  const { run, task } = input as JsonObject;
  return isTaskInput({ run, task });
}

type Verify = (input: VerificationInput, signal?: AbortSignal) => Promise<VerificationOutput>;

export function qualityVerifierTool(verify: Verify) {
  return tool({
    name: "quality_verifier", inputSchema: schema,
    description: "Check one authorised repair against its immutable base and return verification evidence.",
    annotations: { readOnly: true, destructive: false, idempotent: true, risk: "low" },
    async execute({ callId: _callId, ...input }, context): Promise<JsonObject> {
      if (!valid(input)) throw new Error("Invalid verification input.");
      const result = await verify(input, context.signal);
      const outcome: JsonObject = result.outcome.status === "succeeded" ? { status: result.outcome.status } :
        { status: result.outcome.status, error: { ...result.outcome.error } };
      return { ...result, checks: result.checks.map(check => ({ ...check })), outcome };
    }
  });
}

export function qualityVerifierRegistry(verify: Verify): ToolRegistry {
  return new ToolRegistry({ validateInput: true }).register(qualityVerifierTool(verify));
}
