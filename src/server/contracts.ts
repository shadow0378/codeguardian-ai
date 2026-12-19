import type { AgentName, AgentStep, ExecutionStatus, IssueSeverity, TaskAttempt, WorkflowCheckpoint } from "../types.js";
import type { Delivery, RunStatus, Stage } from "../workflow/types.js";
import type { MorningDashboard } from "../agents/morning-report/index.js";

export interface HealthResponse { status: "ok"; checkedAt: string }
export interface Problem { code: string; retryable: boolean }
export type ReportMetrics = MorningDashboard["metrics"];
export interface RunSummary {
  workflowRunId: string;
  repository: string;
  branch: string;
  mode: "offline" | "live";
  status: RunStatus;
  stage: Stage | "done";
  startedAt: string;
  endedAt: string | null;
  totals: Pick<ReportMetrics, "findings" | "tasks" | "verified" | "unresolved"> | null;
}
export interface RunResponse extends RunSummary {
  workflowId: string;
  baseCommit: string;
  nextStep: AgentStep | null;
  delivery: Delivery;
}
export interface Page<T> { items: T[]; nextCursor: string | null }
export interface PageRequest { limit: number; cursor?: string }
export type RunsResponse = Page<RunSummary>;
export interface ReportResponse {
  workflowRunId: string;
  generatedAt: string;
  summary: string | null;
  metrics: ReportMetrics;
  verified: TaskAttempt[];
  unresolved: TaskAttempt[];
  errors: Problem[];
  nextSteps: (string | null)[];
}
export interface AgentActivity {
  agent: AgentName;
  events: number;
  failedEvents: number;
  retryEvents: number;
  lastStatus: ExecutionStatus | null;
  lastAt: string | null;
}
export interface AgentsResponse { workflowRunId: string; agents: AgentActivity[] }
export const checks = ["identity", "file-scope", "base-snapshot", "patch-integrity", "expected-change",
  "formatting", "typescript", "automated-tests", "regression", "sonarqube"] as const;
type Outcome = "succeeded" | "failed";
export interface TaskView extends TaskAttempt {
  issue: { issueId: string; severity: IssueSeverity; filePath: string | null; line: number | null; detectedAt: string };
  objective: string | null;
  status: ExecutionStatus;
  maxRetries: number;
  createdAt: string;
  updatedAt: string;
  error: Problem | null;
  repairStatus: Outcome | null;
  verification: {
    status: Outcome;
    checks: { name: typeof checks[number]; status: "passed" | "failed" | "skipped" }[];
  } | null;
}
export interface TasksResponse { workflowRunId: string; tasks: TaskView[] }
export interface EventView {
  eventId: string;
  timestamp: string;
  step: AgentStep;
  status: ExecutionStatus;
  error: Problem | null;
}
export interface EventsResponse extends Page<EventView> { workflowRunId: string }
export interface RecoveryResponse {
  workflowRunId: string;
  phase: WorkflowCheckpoint["phase"];
  checkpointAt: string;
  nextStep: AgentStep | null;
  workflowResumedAt: string[];
  recovery: {
    recovered: { taskId: string; failedAttempt: number; verifiedAttempt: number }[];
    resumptions: { agent: AgentName; timestamp: string; taskId: string | null }[];
  } | null;
}
export type DigestRecord =
  | { status: "not_found" | "uncertain"; attempts: null; updatedAt: null }
  | { status: "in_progress" | "accepted" | "partial" | "failed" | "uncertain"; attempts: 0 | 1 | 2 | 3; updatedAt: string };
export interface EmailStatusResponse { workflowRunId: string; delivery: Delivery; digest: DigestRecord }

export interface Responses {
  health: HealthResponse;
  runs: RunsResponse;
  run: RunResponse;
  report: ReportResponse;
  agents: AgentsResponse;
  tasks: TasksResponse;
  events: EventsResponse;
  recovery: RecoveryResponse;
  "email-status": EmailStatusResponse;
}
