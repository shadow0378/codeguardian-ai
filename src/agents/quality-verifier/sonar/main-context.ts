import type { MockAcquisitionInput, MockApproval } from "./acquisition.js";
import { fields, identifier, timestamp } from "./binding.js";
import { createMockAcquirer, type MockAcquisitionResult, type MockClock, type MockCommand, type MockReply } from "./lifecycle.js";
import { prepareScannerPair, type ScannerPair, type ScannerPins } from "./scanner.js";

/** Normalized fixture requirements, not a Cloud response schema. Bracket the entire paged read. */
export interface MockMainSnapshot {
  readonly kind: "mock-main-snapshot/v1";
  readonly inputDigest: string;
  readonly scannerTaskId: string;
  readonly previousAnalysisId: string | null;
  readonly headBeforeRead: string;
  readonly headAfterRead: string;
  readonly issuesAnalysisId: string;
  readonly gateAnalysisId: string;
  readonly scope: "overall";
  readonly targetMatches: number;
  readonly capturedAt: string;
}

type Evidence = Extract<MockReply, { status: "evidence" }> & { readonly snapshot: MockMainSnapshot };
export type MockScannerReply = Exclude<MockReply, { status: "evidence" }> | Evidence;
export interface MockScannerProvider {
  readonly kind: "simulated-main-scanner/v1";
  respond(command: MockCommand, input: ScannerPair["baseline"], signal: AbortSignal): Promise<MockScannerReply>;
}

interface Session {
  readonly pair: ScannerPair;
  baseline?: { analysisId: string; previousAnalysisId: string | null };
}

export function matchesRead(snapshot: MockMainSnapshot, command: Extract<MockCommand, { action: "retrieve" }>,
                            inputDigest: string, matches: 0 | 1, completedAt: string, now: number) {
  const { taskId, analysisId } = command;
  if (!fields(snapshot, "kind", "inputDigest", "scannerTaskId", "previousAnalysisId", "headBeforeRead", "headAfterRead",
      "issuesAnalysisId", "gateAnalysisId", "scope", "targetMatches", "capturedAt") ||
      snapshot.kind !== "mock-main-snapshot/v1" || snapshot.inputDigest !== inputDigest ||
      snapshot.scannerTaskId !== taskId || snapshot.headBeforeRead !== analysisId || snapshot.headAfterRead !== analysisId ||
      snapshot.issuesAnalysisId !== analysisId || snapshot.gateAnalysisId !== analysisId ||
      snapshot.scope !== "overall" || snapshot.targetMatches !== matches || !timestamp(snapshot.capturedAt) ||
      !timestamp(completedAt) || snapshot.capturedAt < completedAt ||
      !Number.isSafeInteger(now) || Date.parse(snapshot.capturedAt) > now) return false;
  return true;
}

function matchesSnapshot(session: Session, command: Extract<MockCommand, { action: "retrieve" }>,
                         reply: Evidence, now: number) {
  const { phase, analysisId } = command;
  if (!fields(reply, "operationDigest", "status", "analysis", "snapshot") ||
      !matchesRead(reply.snapshot, command, session.pair[phase].digest, 1, reply.analysis.completedAt, now)) return false;
  const previous = reply.snapshot.previousAnalysisId;
  if (phase === "candidate") {
    const baseline = session.baseline;
    return !!baseline && previous === baseline.analysisId && analysisId !== baseline.previousAnalysisId;
  }
  return previous === null || (identifier(previous) && previous !== analysisId);
}

/** One simulation owner for the single mutable main context. C2B retains approval, timing and replay checks. */
export function createMockScannerAcquirer(provider: MockScannerProvider, clock: MockClock) {
  let active: Session | undefined;
  let interrupted = false;
  const acquire = createMockAcquirer({
    kind: "simulated-sonar-provider/v1",
    async respond(command, signal) {
      const session = active!;
      const reply = await provider.respond(command, session.pair[command.phase], signal);
      if (reply.status !== "evidence") return reply;
      if (command.action !== "retrieve" || !matchesSnapshot(session, command, reply, clock.now())) {
        return { operationDigest: command.operationDigest, status: "unavailable" };
      }
      // C2B validates this analysis and remeasures the pair before issuing any candidate command.
      if (command.phase === "baseline") {
        session.baseline = { analysisId: command.analysisId, previousAnalysisId: reply.snapshot.previousAnalysisId };
      }
      return { operationDigest: reply.operationDigest, status: "evidence", analysis: reply.analysis };
    }
  }, clock);

  return async function run(input: MockAcquisitionInput, pins: ScannerPins, approval?: MockApproval,
                            cancel?: AbortSignal): Promise<MockAcquisitionResult> {
    const offline = { kind: "mock-sonar-acquisition/v1", verified: false, externalConfirmation: false, trace: [] } as const;
    if (active) return { ...offline, state: "rejected", reason: "DUPLICATE" };
    if (interrupted) return { ...offline, state: "reconciliation-required", reason: "AMBIGUOUS_SUBMISSION" };
    const pair = prepareScannerPair(input, pins);
    if (!pair || provider.kind !== "simulated-main-scanner/v1") {
      return { ...offline, state: "rejected", reason: "INVALID_REQUEST" };
    }
    active = { pair };
    try {
      const result = await acquire(input, approval, cancel);
      // Another attempt cannot safely reuse main while an unaccounted-for task could still publish.
      const last = result.trace.at(-1)?.step;
      const notStarted = result.state !== "evaluated" && (result.reason === "SCANNER_INPUT_REJECTED" ||
        result.reason === "CREDENTIAL_UNAVAILABLE" || result.reason === "CAPABILITY_UNAVAILABLE");
      interrupted = !notStarted && result.state !== "failed" && (last === "submission-requested" || last === "submitted" ||
        last === "pending" || last === "processing");
      return result;
    } finally {
      active = undefined;
    }
  };
}
