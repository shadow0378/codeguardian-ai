import type { AgentWorkflowCheckpoint, ModelProvider } from "@future-agi/omega-core";
import type { AgentName, RunContext, TaskInput, WorkflowCheckpoint } from "../types.js";
import type { RepairWorkspace } from "../agents/code-repair/index.js";
import type { TrustedTest } from "../agents/quality-verifier/index.js";
import type { EmailDraft, ReportChannels } from "../agents/morning-report/index.js";
import type { ScanEvidence } from "../agents/repository-scanner/index.js";
import type { PlanningDecision } from "../agents/task-planner/index.js";
import type { SonarOptions } from "../integrations/sonarqube/client.js";
import type { RevisionHost } from "./authorization.js";
import type { Dependencies as EmailDependencies } from "../integrations/email/delivery.js";

export const agents = {
  scan: "repository-scanner", plan: "task-planner", repair: "code-repair",
  verify: "quality-verifier", report: "morning-report-generator"
} as const satisfies Record<string, AgentName>;
export type Stage = keyof typeof agents;
export type RunStatus = "running" | "succeeded" | "partial" | "failed" | "cancelled";
export type Delivery = "disabled" | "pending" | "sending" | "sent" | "failed" | "uncertain";

export interface Grant {
  readonly workspace: RepairWorkspace;
  readonly tests: readonly TrustedTest[];
  readonly requireSonar?: boolean;
}

/** Returned only by a trusted host, never constructed from the planner output or a checkpoint. */
export type Authorize = (input: TaskInput, signal: AbortSignal) => Promise<Grant | undefined>;
export type DeliverEmail = (draft: EmailDraft, context: {
  readonly deliveryId: string; readonly run: RunContext; readonly signal: AbortSignal;
}) => Promise<void>;

/** A trusted host capability, never persisted or supplied by an agent or dashboard. */
export interface WorkflowEmail {
  readonly approve: (request: {
    readonly run: RunContext;
    readonly branch: string;
    readonly deliveryId: string;
    readonly recipients: readonly string[];
  }, signal: AbortSignal) => boolean | Promise<boolean>;
  readonly dependencies?: EmailDependencies;
}

export interface Target {
  readonly repository: string;
  readonly branch: string;
  readonly baseCommit: string;
}

export type WorkflowOptions = {
  readonly root?: string;
  readonly signal?: AbortSignal;
  readonly stageTimeoutMs?: number;
  readonly authorize?: Authorize;
  readonly plannerProvider?: ModelProvider;
  readonly deliverEmail?: DeliverEmail;
  /** Result-aware digest sender. Mutually exclusive with the legacy draft callback. */
  readonly email?: WorkflowEmail;
  /** Notified only after a step and its native Omega checkpoint are safe on disk. */
  readonly onCheckpoint?: (stage: Stage, runId: string) => void | Promise<void>;
} & (
  | { readonly mode: "live"; readonly transport?: never; readonly revisionHost?: never }
  | { readonly mode: "offline"; readonly transport: NonNullable<SonarOptions["transport"]>; readonly revisionHost?: RevisionHost }
);

export interface ArtifactRef {
  readonly taskId: string;
  readonly retryCount: number;
  readonly filePath: string;
  readonly baseHash: string;
  readonly patchRef: string;
  readonly requireSonar: boolean;
  /** Comparison only: reviewed scan, attempt, baseline and test policy. */
  readonly bindingHash?: string;
}

export interface RunLog {
  at: string;
  kind: string;
  stage?: Stage;
  taskId?: string;
  retryCount?: number;
  status?: string;
  code?: string;
  check?: string;
  durationMs?: number;
  omegaRunId?: string;
}

// Agent 5 receives only this shared projection, never host capabilities or recovery metadata.
export type Snapshot = {
  -readonly [K in keyof WorkflowCheckpoint]: WorkflowCheckpoint[K] extends readonly (infer T)[] ? T[] : WorkflowCheckpoint[K];
};

export interface RunState {
  version: 1;
  mode: WorkflowOptions["mode"];
  branch: string;
  stage: Stage | "done";
  status: RunStatus;
  cursor: number;
  checkpoint: Snapshot;
  omega?: AgentWorkflowCheckpoint;
  /** A tool may finish just before Omega records the superstep. Replay the receipt, not the agent. */
  receipt?: { stage: Stage; done: boolean };
  evidence?: ScanEvidence;
  scanBindings?: Record<string, string>;
  exclusions: PlanningDecision[];
  artifacts: ArtifactRef[];
  logs: RunLog[];
  channels?: ReportChannels;
  delivery: Delivery;
  endedAt?: string;
}

export function log(state: RunState, kind: string, fields: Omit<RunLog, "at" | "kind"> = {}) {
  state.logs.push({ at: new Date().toISOString(), kind, ...fields });
}
