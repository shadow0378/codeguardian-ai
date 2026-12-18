import { agent, createOmega } from "@future-agi/omega-sdk";
import { jsonObjectSchema, validateAgainstSchema, type ModelProvider } from "@future-agi/omega-core";
import type { RepositoryIssue, RunContext, ScanResult } from "../../types.js";
import { compareLocation, type Candidate } from "./policy.js";

const id = { type: "string", minLength: 1, maxLength: 256, pattern: "\\S" };
const text = { ...id, maxLength: 4096 };
const timestamp = { type: "string", format: "date-time", pattern: "Z$" };
const runSchema = jsonObjectSchema({
  workflowId: id, workflowRunId: id, traceId: id, repository: text,
  // An empty SHA is reportable, but never evidence of a verified revision.
  baseCommit: { type: "string", maxLength: 256 }, startedAt: timestamp
});
const issueSchema = jsonObjectSchema({
  issueId: { type: "string", format: "uuid" }, description: text, filePath: text,
  line: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  severity: { type: "string", enum: ["low", "medium", "high", "critical"] }, detectedAt: timestamp
}, { required: ["issueId", "description", "filePath", "severity", "detectedAt"] });
const scanSchema = jsonObjectSchema({ run: runSchema, issues: { type: "array", maxItems: 10_000 } });

export function isIssue(value: unknown): value is RepositoryIssue {
  return validateAgainstSchema(value, issueSchema).valid;
}

export function isScan(value: ScanResult): boolean {
  return validateAgainstSchema(value, scanSchema).valid && Array.from(value.issues).every(isIssue);
}

interface RankInput {
  index: number;
  severity: RepositoryIssue["severity"];
  risk: number;
  scope: number;
}

function compare(a: RankInput, b: RankInput): number {
  return Number(b.severity === "medium") - Number(a.severity === "medium") ||
    a.risk - b.risk || a.scope - b.scope || a.index - b.index;
}

// A deterministic local Omega provider. No project data, descriptions or tools are needed to rank.
const offlineRanker: ModelProvider = {
  id: "local-maintenance-priority", supports: ["text"],
  async generate({ messages }) {
    const input = messages.at(-1)?.content;
    if (typeof input !== "string") throw new Error("Expected priority facts.");
    const facts: RankInput[] = JSON.parse(input);
    return { content: JSON.stringify({ order: facts.sort(compare).map(fact => fact.index) }) };
  }
};

export function createRanker(provider: ModelProvider = offlineRanker) {
  const planner = agent({
    id: "task-planner", name: "Task Planner", model: provider.id,
    instructions: "Rank eligible maintenance candidates. Return each index once, medium before low severity, " +
      "then lower risk, smaller scope and smaller index first. Do not propose edits or commands.",
    tools: [], sandbox: "none", memory: false, learning: false
  });
  const app = createOmega({ providers: [provider], agents: [planner], journal: false, maxTurns: 1 });
  return async (run: RunContext, candidates: Candidate[]): Promise<Candidate[]> => {
    if (!candidates.length) return [];
    candidates.sort(compareLocation);
    const facts = candidates.map(({ issue, risk, scope }, index) => ({ index, severity: issue.severity, risk, scope }));
    const { value } = await app.runJson<{ order: number[] }>(JSON.stringify(facts), {
      sessionId: run.workflowRunId, maxRepairs: 0, maxHandoffs: 0,
      output: jsonObjectSchema({ order: {
        type: "array", minItems: facts.length, maxItems: facts.length,
        items: { type: "integer", minimum: 0, maximum: facts.length - 1 }
      } })
    });
    // Range and length are checked by Omega. Strict ordering also rules out repeats and omissions.
    const { order } = value;
    if (order.some((index, i) => i > 0 && compare(facts[order[i - 1]], facts[index]) >= 0)) {
      throw new Error("Priority order violates planning policy.");
    }
    return order.map(index => candidates[index]);
  };
}
