import { tool, ToolRegistry, type JsonObject } from "@future-agi/omega-core";
import { checkpointSchema } from "./checkpoint.js";
import type { createMorningReportGenerator, MorningInput } from "./agent.js";

type Generate = ReturnType<typeof createMorningReportGenerator>;

export function morningReportTool(generate: Generate) {
  return tool({
    name: "morning_report_generator",
    description: "Draft a morning report from a workflow checkpoint. Never send email or run maintenance actions.",
    inputSchema: checkpointSchema,
    annotations: { readOnly: true, destructive: false, risk: "low" },
    async execute({ callId: _callId, ...input }, context): Promise<JsonObject> {
      // Omega 1.5 passes callId separately from the validated payload. The typed
      // entry point validates the full checkpoint even outside the registry.
      const report = await generate(input as unknown as MorningInput, context.signal);
      return JSON.parse(JSON.stringify(report));
    }
  });
}

export function morningReportRegistry(generate: Generate): ToolRegistry {
  return new ToolRegistry({ validateInput: true }).register(morningReportTool(generate));
}
