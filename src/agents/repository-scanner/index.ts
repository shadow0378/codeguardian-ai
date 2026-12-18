import { randomUUID } from "node:crypto";
import { agent, runAgent, tool } from "@future-agi/omega-sdk";
import type { ModelProvider } from "@future-agi/omega-core";
import type {
  AgentExecutionEvent, AgentInput, AgentOutput, ExecutionError, MorningReport
} from "../../types.js";
import { readSonarAnalysis, type SonarOptions } from "../../integrations/sonarqube/client.js";
import { ScanError, type SonarFinding } from "../../integrations/sonarqube/findings.js";

type Input = AgentInput<"repository-scanner">;
type Output = AgentOutput<"repository-scanner">;
type Analysis = Awaited<ReturnType<typeof readSonarAnalysis>>;

/** Separate from ScanResult so unverified issues cannot become planner input. */
export type ScanEvidence = {
  readonly run: Input;
  readonly branch: string;
  readonly analyzedAt: string | null;
  readonly findings: readonly SonarFinding[];
} & (
  | { verification: "verified"; revision: string }
  | { verification: "unverified"; revision: null; morningReport: Pick<MorningReport, "summary" | "errors" | "nextSteps"> }
);

export interface ScannerOptions extends SonarOptions {
  readonly onEvent: (event: AgentExecutionEvent) => void;
  readonly onEvidence: (evidence: ScanEvidence) => void | Promise<void>;
}

const toolName = "read_sonar_findings";
// The provider only routes the call. It cannot generate findings, choose a project or see credentials.
const router: ModelProvider = {
  id: "repository-scanner-router",
  supports: ["text"],
  async generate() {
    return { content: "", toolCalls: [{ id: randomUUID(), name: toolName, arguments: {} }] };
  }
};

async function runScannerTool(run: Input, options: ScannerOptions, onRetry: (error: ScanError, attempt: number) => void) {
  // Keep full findings in this invocation, not in the model transcript, journal or shared memory.
  let analysis: Analysis | undefined;
  const read = tool({
    name: toolName,
    description: "Read existing maintainability and reliability findings for the selected branch.",
    annotations: { readOnly: true, destructive: false, idempotent: true, risk: "low" },
    async execute(_input, context) {
      analysis = await readSonarAnalysis(run.baseCommit, { ...options, signal: context.signal, onRetry });
      return { count: analysis.findings.length, verified: analysis.revision !== null };
    }
  });
  const scanner = agent({
    id: "repository-scanner", name: "Repository Scanner", model: router.id,
    instructions: "Read the selected project's existing quality findings once. Do not change the repository.",
    tools: [read], toolUseBehavior: "stop_on_first_tool", memory: false, learning: false, sandbox: "none"
  });
  const result = await runAgent(scanner, {
    input: "Read the branch analysis.", sessionId: run.workflowRunId,
    metadata: { workflowId: run.workflowId, workflowRunId: run.workflowRunId, traceId: run.traceId, baseCommit: run.baseCommit }
  }, {
    providers: [router], maxTurns: 1, journal: false,
    run: { maxToolCalls: 1, toolErrors: "raise" }
  });
  if (!analysis || result.toolResults.length !== 1 || !result.toolResults[0].ok) {
    throw new ScanError("OMEGA_TOOL_FAILED", "Omega did not complete the read-only scanner tool.");
  }
  return analysis;
}

export function createRepositoryScanner(options: ScannerOptions): (run: Input) => Promise<Output> {
  return async run => {
    const emit = (status: AgentExecutionEvent["status"], message: string, error?: ExecutionError) => {
      options.onEvent({
        eventId: randomUUID(), workflowRunId: run.workflowRunId, traceId: run.traceId,
        timestamp: new Date().toISOString(), step: { agent: "repository-scanner" },
        status, message, ...(error && { error })
      });
    };
    emit("running", "Reading SonarQube Cloud branch analysis.");
    try {
      const analysis = await runScannerTool(run, options, (error, attempt) => {
        emit("retrying", `Retrying SonarQube request (attempt ${attempt}).`, error.toJSON());
      });
      const { revision, findings, analyzedAt } = analysis;
      const evidence = { run, branch: options.branch, analyzedAt, findings };
      if (revision === null) {
        const summary = `SonarQube supplied no analysis commit SHA. ${findings.length} findings are unverified and withheld from repair.`;
        const error: ExecutionError = { code: "REVISION_UNVERIFIED", message: summary, retryable: false };
        await options.onEvidence({
          ...evidence, verification: "unverified", revision,
          morningReport: { summary, errors: [error], nextSteps: ["Confirm the analyzed commit before allowing automatic repairs."] }
        });
        emit("waiting", summary, error);
        return { run, issues: [] };
      }
      await options.onEvidence({ ...evidence, verification: "verified", revision });
      emit("succeeded", `Verified SonarQube analysis: ${findings.length} distinct findings.`);
      return { run, issues: findings.map(finding => finding.issue) };
    } catch (cause) {
      const error = cause instanceof ScanError ? cause : new ScanError("SCAN_FAILED", "Repository scan could not complete.");
      emit("failed", error.message, error.toJSON());
      throw error;
    }
  };
}
