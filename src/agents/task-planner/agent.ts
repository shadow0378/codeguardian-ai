import { randomUUID, type UUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ModelProvider } from "@future-agi/omega-core";
import type {
  AgentExecutionEvent, AgentInput, AgentOutput, MaintenanceTask, MorningReport, RepositoryIssue
} from "../../types.js";
import type { ScanEvidence } from "../repository-scanner/index.js";
import { createRanker, isIssue, isScan } from "./omega.js";
import { classify, makeTask, reasons, type Candidate, type DecisionCode } from "./policy.js";

export type PlannerInput = AgentInput<"task-planner">;
export type PlannerOutput = AgentOutput<"task-planner">;

export interface PlanningDecision {
  readonly issue: RepositoryIssue;
  readonly code: DecisionCode;
  readonly reason: string;
  readonly taskId?: UUID;
  readonly blockedBy?: UUID;
}

export interface PlanningReport extends Pick<MorningReport, "run" | "summary" | "errors" | "nextSteps"> {
  readonly decisions: readonly PlanningDecision[];
}

export interface PlannerOptions {
  /** Bind the scanner's onEvidence record at the trusted call site, never in the scan payload. */
  readonly evidence?: ScanEvidence;
  /** Only for trusted legacy inputs without rule IDs. Leave disabled for SonarQube scans. */
  readonly trustedLegacyDiagnostics?: boolean;
  readonly onReport: (report: PlanningReport) => void | Promise<void>;
  readonly onEvent?: (event: AgentExecutionEvent) => void;
  readonly provider?: ModelProvider;
}

const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

function revisionProblem({ run }: PlannerInput, evidence?: ScanEvidence) {
  if (!fullSha.test(run.baseCommit) || evidence?.verification !== "verified" ||
      typeof evidence.revision !== "string" || !fullSha.test(evidence.revision)) return "UNVERIFIED";
  if (!isDeepStrictEqual(run, evidence.run) || run.baseCommit.toLowerCase() !== evidence.revision.toLowerCase()) {
    return "STALE";
  }
}

// Compare the entire evidence record as well as the shared issue: conflicting rules are ambiguous.
function indexIssues<T>(items: readonly T[], issueOf: (item: T) => RepositoryIssue) {
  const index = new Map<string, T | null>();
  for (const item of items) {
    const key = issueOf(item).issueId.toLowerCase();
    const previous = index.get(key);
    index.set(key, previous === undefined || isDeepStrictEqual(previous, item) ? item : null);
  }
  return index;
}

function decision(issue: RepositoryIssue, code: DecisionCode): PlanningDecision {
  return { issue, code, reason: reasons[code] };
}

function assess(scan: PlannerInput, evidence: ScanEvidence | undefined, decisions: PlanningDecision[],
                trustedLegacyDiagnostics: boolean): {
  problem: "STALE" | "UNVERIFIED" | undefined; candidates: Candidate[];
} {
  const problem = revisionProblem(scan, evidence);
  const sources = evidence && isDeepStrictEqual(scan.run, evidence.run)
    ? evidence.findings.filter(finding => isIssue(finding.issue)) : [];
  const candidates: Candidate[] = [];
  if (problem) {
    // Agent 1 deliberately withholds unverified issues from ScanResult, even for nonempty scans.
    const excluded = [...scan.issues];
    const present = indexIssues(excluded, issue => issue);
    for (const { issue: source } of sources) {
      if (!present.has(source.issueId.toLowerCase())) excluded.push(source);
    }
    for (const issue of excluded) decisions.push(decision(issue, problem));
    return { problem, candidates };
  }

  const verified = indexIssues(sources, finding => finding.issue);
  const received = indexIssues(scan.issues, issue => issue);
  const seen = new Set<string>();
  for (const issue of scan.issues) {
    const key = issue.issueId.toLowerCase();
    const source = verified.get(key);
    if (!received.get(key) || !source || !isDeepStrictEqual(source.issue, issue)) {
      decisions.push(decision(issue, "UNCONFIRMED"));
    } else if (seen.has(key)) {
      decisions.push(decision(issue, "DUPLICATE"));
    } else {
      seen.add(key);
      const result = classify(issue, source.rule, trustedLegacyDiagnostics);
      if (typeof result === "string") decisions.push(decision(issue, result));
      else candidates.push(result);
    }
  }
  return { problem, candidates };
}

/** One planner per scanner evidence record. Only newly reserved repairs are returned. */
export function createTaskPlanner(options: PlannerOptions) {
  const evidence = structuredClone(options.evidence);
  const trustedLegacyDiagnostics = options.trustedLegacyDiagnostics === true;
  const rank = createRanker(options.provider);
  const reserved = new Map<string, UUID>();

  return async function plan(input: PlannerInput): Promise<PlannerOutput> {
    if (!isScan(input)) throw new TypeError("Invalid ScanResult. Expected a run and well-formed repository issues.");
    const scan = structuredClone(input);
    const { run } = scan;
    function emit(status: AgentExecutionEvent["status"], message: string, code?: string) {
      const event: AgentExecutionEvent = {
        eventId: randomUUID(), workflowRunId: run.workflowRunId, traceId: run.traceId,
        timestamp: new Date().toISOString(), step: { agent: "task-planner" }, status, message,
        ...(code && { error: { code, message, retryable: false } })
      };
      try { options.onEvent?.(event); } catch { /* Observers do not control planning. */ }
    }
    emit("running", "Checking scanner evidence and repair eligibility.");
    const decisions: PlanningDecision[] = [];
    const { problem, candidates } = assess(scan, evidence, decisions, trustedLegacyDiagnostics);
    const tasks: MaintenanceTask[] = [];
    const claimed: string[] = [];
    try {
      // No await between checking a file and reserving it, even for overlapping calls.
      for (const candidate of await rank(run, candidates)) {
        const task = makeTask(run, candidate);
        const blocker = reserved.get(candidate.file);
        if (blocker) {
          const code = blocker === task.taskId ? "DUPLICATE" : "FILE_CONFLICT";
          decisions.push({ ...decision(candidate.issue, code), blockedBy: blocker });
          continue;
        }
        reserved.set(candidate.file, task.taskId);
        claimed.push(candidate.file);
        tasks.push(task);
        decisions.push({ ...decision(candidate.issue, "PLANNED"), taskId: task.taskId });
      }
      const summary = `${tasks.length} new tasks; ${decisions.length - tasks.length} findings withheld.`;
      await options.onReport(structuredClone({
        run, summary, decisions,
        errors: problem ? [{ code: problem, message: reasons[problem], retryable: false }] : [],
        nextSteps: [...new Set(decisions.filter(item => item.code !== "PLANNED" && item.code !== "DUPLICATE")
          .map(item => item.reason))]
      }));
      emit(problem ? "waiting" : "succeeded", problem ? reasons[problem] : summary, problem);
      return tasks;
    } catch {
      for (const file of claimed) reserved.delete(file);
      const message = "Planning failed validation or reporting. No new tasks were issued.";
      emit("failed", message, "PLANNING_FAILED");
      throw new Error(message);
    }
  };
}
