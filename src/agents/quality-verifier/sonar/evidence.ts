import type { RepositoryIssue } from "../../../types.js";
import type { SonarFinding } from "../../../integrations/sonarqube/findings.js";
import type { parseIntObjective } from "../../parse-int-policy.js";
import type { HostPolicy, ProjectBinding, ProjectTarget } from "../project/policy.js";

type Context = { readonly kind: "branch" | "pullRequest"; readonly id: string };
type Project = { readonly organization: string; readonly project: string; readonly context: Context };

// Stable syntax/context fingerprint, not a line number or a cross-project issue key.
type Occurrence = Pick<SonarFinding, "key"> & Pick<RepositoryIssue, "filePath"> & {
  readonly rule: "typescript:S7773";
  readonly line: number;
  readonly occurrenceDigest: string;
};

type Destination = Project & {
  readonly scopeDigest: string;
  readonly configurationDigest: string;
  readonly scannerDigest: string;
};

/** Independent fixture expectations. No field in this plan authorizes an operation. */
export interface MockPlan {
  readonly target: ProjectTarget;
  readonly projectPolicy: HostPolicy;
  readonly projectEvidenceDigest: string;
  readonly original: Project & Occurrence & { readonly analysisId: string; readonly analyzedAt: string };
  readonly objective: typeof parseIntObjective;
  readonly baselineHash: string;
  readonly candidateHash: string;
  readonly candidateRevision: string | null; // null for an uncommitted tree, never borrow the base SHA
  readonly destination: Destination;
  readonly windowStart: string;
  readonly asOf: string;
}

// A reference to an independently pinned synthetic comparison, not a Docker attestation.
export interface MockProjectReceipt {
  readonly kind: "mock-project-receipt/v1";
  readonly binding: ProjectBinding;
  readonly evidenceDigest: string;
  readonly outcome: "would-pass" | "rejected" | "incomplete";
}

export interface MockAnalysis {
  readonly kind: "mock-sonar-analysis/v1";
  readonly bindingDigest: string;
  readonly phase: "baseline" | "candidate";
  readonly destination: Destination;
  readonly revision: string | null;
  readonly treeDigest: string;
  readonly fileHash: string;
  readonly taskId: string;
  readonly analysisId: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly scannerExitCode: number;
  readonly taskStatus: "success" | "failed" | "cancelled" | "pending";
  readonly complete: boolean;
  readonly fileAnalyzed: boolean;
  readonly ruleActive: boolean;
  // A positive disposition of the reproduced occurrence, not an empty issues query.
  readonly target: Occurrence & { readonly status: "open" | "fixed" | "suppressed" | "accepted" | "unknown" };
  readonly otherFindingCount: number;
  readonly otherFindings: readonly string[]; // stable, unique relevant occurrence digests
  readonly qualityGate: "passed" | "failed" | "unknown";
}

export interface MockEvidence {
  readonly kind: "mock-sonar-pair/v1";
  readonly project: MockProjectReceipt;
  readonly baseline: MockAnalysis;
  readonly candidate: MockAnalysis;
}

export type Unavailable = "INVALID_PLAN" | "INVALID_EVIDENCE" | "PROJECT_EVIDENCE" | "IDENTITY_MISMATCH" |
  "ANALYSIS_INCOMPLETE" | "STALE_ANALYSIS" | "SCOPE_UNPROVEN" | "TARGET_MISMATCH" | "BASELINE_NOT_REPRODUCED" |
  "RESOLUTION_UNPROVEN" | "GATE_UNKNOWN";

type Decision = { readonly outcome: "would-pass"; readonly reason: "CLEAN_PAIR" } |
  { readonly outcome: "rejected"; readonly reason: "TARGET_PRESENT" | "REGRESSION" | "GATE_FAILED" } |
  { readonly outcome: "unavailable"; readonly reason: Unavailable };

export type MockAssessment = Decision & {
  readonly kind: "mock-sonar-assessment/v1";
  readonly verified: false;
  readonly externalConfirmation: false;
  readonly repositoryChange: "not-assessed";
  readonly project: "would-pass" | "unavailable";
  readonly target: "resolved" | "present" | "unknown";
  readonly qualityGate: MockAnalysis["qualityGate"];
  readonly newFindings: readonly string[];
  readonly evidenceDigest?: string;
};
