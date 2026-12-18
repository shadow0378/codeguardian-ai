import type { UUID } from "node:crypto";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowStepResult,
  AgentWorkflowStreamEvent
} from "@future-agi/omega-core";

export type IssueSeverity = "low" | "medium" | "high" | "critical";
export type ExecutionStatus = AgentWorkflowStepResult["status"] | "pending" | "running" | "retrying";

/** One repository revision per run. All timestamps are UTC ISO 8601 strings. */
export interface RunContext extends Pick<AgentWorkflowStreamEvent, "workflowId" | "workflowRunId" | "traceId"> {
  readonly repository: string;
  readonly baseCommit: string;
  readonly startedAt: string;
}

export interface ExecutionError {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export interface RepositoryIssue {
  readonly issueId: UUID;
  readonly description: string;
  readonly severity: IssueSeverity;
  /** Repository-relative path, with a one-based line when known. */
  readonly filePath: string;
  readonly line?: number;
  readonly detectedAt: string;
}

export interface ScanResult {
  readonly run: RunContext;
  readonly issues: readonly RepositoryIssue[];
}

/** Allocate taskId once. The initial attempt has retryCount 0. */
export interface TaskAttempt {
  readonly taskId: UUID;
  readonly retryCount: number;
}

export interface MaintenanceTask extends TaskAttempt {
  readonly issue: RepositoryIssue;
  readonly objective: string;
  readonly status: ExecutionStatus;
  readonly maxRetries: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly error?: ExecutionError;
}

type StepTiming = Pick<AgentWorkflowStepResult, "startedAt" | "endedAt">;
type Failure = { readonly status: "failed"; readonly error: ExecutionError };

export interface RepairCandidate {
  readonly patchRef: string;
  readonly changedFiles: readonly string[];
  readonly summary: string;
  readonly commitRef?: string;
}

export interface RepairResult extends TaskAttempt, StepTiming {
  readonly outcome: { readonly status: "succeeded"; readonly change: RepairCandidate } | Failure;
}

export interface VerificationResult extends TaskAttempt, StepTiming {
  readonly patchRef: string;
  readonly checks: readonly {
    readonly name: string;
    readonly status: "passed" | "failed" | "skipped";
    readonly details?: string;
  }[];
  readonly outcome: { readonly status: "succeeded" } | Failure;
}

type TaskAgent = "code-repair" | "quality-verifier";
export type AgentStep =
  | { readonly agent: Exclude<AgentName, TaskAgent> }
  | (TaskAttempt & { readonly agent: TaskAgent });

export interface AgentExecutionEvent extends Pick<AgentWorkflowStreamEvent, "workflowRunId" | "traceId" | "timestamp"> {
  readonly eventId: UUID;
  readonly step: AgentStep;
  readonly status: ExecutionStatus;
  readonly message: string;
  readonly error?: ExecutionError;
}

/** Application snapshot linked to an Omega checkpoint, not the runner's internal state. */
export interface WorkflowCheckpoint extends ScanResult, Pick<AgentWorkflowCheckpoint, "id" | "phase" | "createdAt"> {
  readonly nextStep: AgentStep | null;
  readonly tasks: readonly MaintenanceTask[];
  readonly repairs: readonly RepairResult[];
  readonly verifications: readonly VerificationResult[];
  readonly events: readonly AgentExecutionEvent[];
}

export interface MorningReport {
  readonly run: RunContext;
  readonly generatedAt: string;
  readonly summary: string;
  readonly verified: readonly (TaskAttempt & RepairCandidate)[];
  readonly unresolved: readonly MaintenanceTask[];
  readonly errors: readonly ExecutionError[];
  readonly nextSteps: readonly string[];
}

export interface TaskInput {
  readonly run: RunContext;
  readonly task: MaintenanceTask;
}

export interface AgentContracts {
  "repository-scanner": { input: RunContext; output: ScanResult };
  "task-planner": { input: ScanResult; output: readonly MaintenanceTask[] };
  "code-repair": { input: TaskInput; output: RepairResult };
  "quality-verifier": {
    input: TaskInput & { readonly change: RepairCandidate };
    output: VerificationResult;
  };
  "morning-report-generator": { input: WorkflowCheckpoint; output: MorningReport };
}

export type AgentName = keyof AgentContracts;
export type AgentInput<A extends AgentName> = AgentContracts[A]["input"];
export type AgentOutput<A extends AgentName> = AgentContracts[A]["output"];
