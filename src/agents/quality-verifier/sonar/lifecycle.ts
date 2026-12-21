import { bounded } from "../../../workflow/limits.js";
import { prepareMockAcquisition, type MockAcquisitionInput, type MockAcquisitionRequest, type MockApproval } from "./acquisition.js";
import { canonicalDigest, fields, identifier, prepareMockBinding } from "./binding.js";
import type { MockAnalysis, MockAssessment, MockPlan, Unavailable } from "./evidence.js";
import { evaluateMockSonar, validateAnalysis } from "./policy.js";

type Phase = MockAnalysis["phase"];
type Operation = { readonly phase: Phase; readonly operationDigest: string };
export type MockCommand = Operation & (
  | { readonly action: "submit" }
  | { readonly action: "poll"; readonly taskId: string }
  | { readonly action: "retrieve"; readonly taskId: string; readonly analysisId: string }
);
type PreflightFailure = "SCANNER_INPUT_REJECTED" | "CREDENTIAL_UNAVAILABLE" | "CAPABILITY_UNAVAILABLE";
export type MockReply = { readonly operationDigest: string } & (
  | { readonly status: "not-started"; readonly reason: PreflightFailure }
  | { readonly status: "ambiguous" | "unavailable" }
  | { readonly status: "submitted" | "pending" | "processing" | "failed" | "cancelled"; readonly taskId: string }
  | { readonly status: "completed"; readonly taskId: string; readonly analysisId: string }
  | { readonly status: "evidence"; readonly analysis: MockAnalysis }
);

export interface MockProvider {
  readonly kind: "simulated-sonar-provider/v1";
  respond(command: MockCommand, signal: AbortSignal): Promise<MockReply>;
}

export interface MockClock {
  now(): number;
  until(epochMs: number): AbortSignal;
}

type Step = "prepared" | "awaiting-authorization" | "submission-requested" | "submitted" | "pending" |
  "processing" | "completed" | "retrieved" | "validated";
type Trace = { phase?: Phase; step: Step }[];
type Stopped = "rejected" | "failed" | "cancelled" | "timed-out" | "evidence-unavailable" | "reconciliation-required";
type Reason = Unavailable | PreflightFailure | "INVALID_REQUEST" | "AUTHORIZATION_REQUIRED" | "AUTHORIZATION_EXPIRED" | "DUPLICATE" |
  "AMBIGUOUS_SUBMISSION" | "INVALID_TRANSITION" | "TASK_FAILED" | "CANCELLED" | "DEADLINE" | "POLL_LIMIT" |
  "PROVIDER_FAILURE" | "INVALID_CLOCK";
export type MockAcquisitionResult = {
  readonly kind: "mock-sonar-acquisition/v1";
  readonly verified: false;
  readonly externalConfirmation: false;
  readonly requestDigest?: string;
  readonly trace: Readonly<Trace>;
} & (
  | { readonly state: "evaluated"; readonly assessment: MockAssessment }
  | { readonly state: Stopped; readonly reason: Reason }
);

class Stop {
  constructor(readonly state: Stopped, readonly reason: Reason) {}
}

function lease(clock: MockClock, request: MockAcquisitionRequest, approval?: MockApproval, cancel?: AbortSignal) {
  const end = Date.parse(request.deadline);
  if (!approval || !fields(approval, "kind", "authorizationRef", "requestDigest", "expiresAt") ||
      approval.kind !== "mock-sonar-approval/v1" || approval.authorizationRef !== request.authorizationRef ||
      approval.requestDigest !== request.digest || !Number.isSafeInteger(approval.expiresAt) || approval.expiresAt > end) {
    throw new Stop("rejected", "AUTHORIZATION_REQUIRED");
  }
  const expiry = approval.expiresAt;
  const timer = clock.until(expiry);
  const signal = cancel ? AbortSignal.any([timer, cancel]) : timer;
  let last = Date.parse(request.windowStart);
  function guard() {
    const now = clock.now();
    if (cancel?.aborted) throw new Stop("cancelled", "CANCELLED");
    if (!Number.isSafeInteger(now) || now < last) throw new Stop("rejected", "INVALID_CLOCK");
    if (now >= end) throw new Stop("timed-out", "DEADLINE");
    if (now >= expiry || timer.aborted) throw new Stop("rejected", "AUTHORIZATION_EXPIRED");
    last = now;
    return now;
  }
  return { signal, guard };
}

interface Session extends ReturnType<typeof lease> {
  readonly request: MockAcquisitionRequest;
  readonly plan: MockPlan;
  readonly provider: MockProvider;
  readonly trace: Trace;
  readonly used: Set<string>;
}

async function exchange(session: Session, command: MockCommand) {
  session.guard();
  let reply: MockReply;
  try {
    reply = await bounded(session.signal, () => session.provider.respond(Object.freeze(command), session.signal));
  } catch {
    session.guard();
    if (command.action === "submit") throw new Stop("reconciliation-required", "AMBIGUOUS_SUBMISSION");
    throw new Stop("evidence-unavailable", "PROVIDER_FAILURE");
  }
  session.guard();
  if (!reply || reply.operationDigest !== command.operationDigest) throw new Stop("rejected", "IDENTITY_MISMATCH");
  if (reply.status === "unavailable") {
    if (command.action === "submit") throw new Stop("reconciliation-required", "AMBIGUOUS_SUBMISSION");
    throw new Stop("evidence-unavailable", "ANALYSIS_INCOMPLETE");
  }
  return reply;
}

function reserve(used: Set<string>, key: string) {
  if (used.has(key)) throw new Stop("rejected", "DUPLICATE");
  used.add(key);
}

async function submit(session: Session, operation: Operation) {
  const { phase } = operation;
  session.trace.push({ phase, step: "submission-requested" });
  const reply = await exchange(session, { ...operation, action: "submit" });
  if (reply.status === "ambiguous") throw new Stop("reconciliation-required", "AMBIGUOUS_SUBMISSION");
  if (reply.status === "not-started" && fields(reply, "operationDigest", "status", "reason")) {
    if (reply.reason === "CAPABILITY_UNAVAILABLE") throw new Stop("evidence-unavailable", reply.reason);
    if (reply.reason === "SCANNER_INPUT_REJECTED" || reply.reason === "CREDENTIAL_UNAVAILABLE") {
      throw new Stop("rejected", reply.reason);
    }
  }
  if (reply.status !== "submitted" || !fields(reply, "operationDigest", "status", "taskId") || !identifier(reply.taskId)) {
    throw new Stop("rejected", "INVALID_TRANSITION");
  }
  reserve(session.used, `task:${reply.taskId}`);
  session.trace.push({ phase, step: "submitted" });
  return reply.taskId;
}

async function poll(session: Session, operation: Operation, taskId: string) {
  const { phase } = operation;
  let processing = false;
  for (let read = 0; read < 5; read++) {
    const reply = await exchange(session, { ...operation, action: "poll", taskId });
    if (!("taskId" in reply) || reply.taskId !== taskId) throw new Stop("rejected", "IDENTITY_MISMATCH");
    if (reply.status === "completed") {
      if (!fields(reply, "operationDigest", "status", "taskId", "analysisId") || !identifier(reply.analysisId) ||
          reply.analysisId === session.plan.original.analysisId) throw new Stop("rejected", "IDENTITY_MISMATCH");
      reserve(session.used, `analysis:${reply.analysisId}`);
      session.trace.push({ phase, step: "completed" });
      return reply.analysisId;
    }
    if (!fields(reply, "operationDigest", "status", "taskId")) throw new Stop("rejected", "INVALID_EVIDENCE");
    if (reply.status === "failed") throw new Stop("failed", "TASK_FAILED");
    if (reply.status === "cancelled") throw new Stop("cancelled", "CANCELLED");
    if (reply.status === "processing") processing = true;
    else if (reply.status !== "pending" || processing) throw new Stop("rejected", "INVALID_TRANSITION");
    session.trace.push({ phase, step: reply.status });
  }
  throw new Stop("timed-out", "POLL_LIMIT");
}

async function acquire(session: Session, phase: Phase) {
  const operation = { phase, operationDigest: canonicalDigest({ requestDigest: session.request.digest, phase }) };
  const submittedAt = session.guard();
  const taskId = await submit(session, operation);
  const analysisId = await poll(session, operation, taskId);
  const observedAt = session.guard();
  const reply = await exchange(session, { ...operation, action: "retrieve", taskId, analysisId });
  if (reply.status !== "evidence" || !fields(reply, "operationDigest", "status", "analysis")) {
    throw new Stop("rejected", "INVALID_TRANSITION");
  }
  session.trace.push({ phase, step: "retrieved" });
  const data = reply.analysis;
  if (data?.taskId !== taskId || data.analysisId !== analysisId) throw new Stop("rejected", "IDENTITY_MISMATCH");
  const expected = prepareMockBinding(session.plan);
  if (!expected) throw new Stop("rejected", "INVALID_PLAN");
  const problem = validateAnalysis(session.plan, expected, phase, data);
  if (problem) throw new Stop("evidence-unavailable", problem);
  if (Date.parse(data.startedAt) < submittedAt || Date.parse(data.completedAt) > observedAt) {
    throw new Stop("rejected", "STALE_ANALYSIS");
  }
  session.trace.push({ phase, step: "validated" });
  return structuredClone(data);
}

// One in-memory owner per simulation. Claim before the first await and never release on ambiguous acceptance.
export function createMockAcquirer(provider: MockProvider, clock: MockClock) {
  const used = new Set<string>();
  return async function run(input: MockAcquisitionInput, approval?: MockApproval, cancel?: AbortSignal): Promise<MockAcquisitionResult> {
    const trace: Trace = [];
    const request = prepareMockAcquisition(input);
    const offline = { kind: "mock-sonar-acquisition/v1", verified: false, externalConfirmation: false,
      requestDigest: request?.digest, trace } as const;
    if (!request) return { ...offline, state: "rejected", reason: "INVALID_REQUEST" };
    trace.push({ step: "prepared" }, { step: "awaiting-authorization" });
    try {
      const access = lease(clock, request, approval, cancel);
      access.guard();
      if (provider.kind !== "simulated-sonar-provider/v1") throw new Stop("rejected", "INVALID_REQUEST");
      const plan = structuredClone(input.plan);
      const project = structuredClone(input.project);
      const session = { ...access, request, plan, provider, trace, used };
      const { workflowRunId, taskId, retryCount } = request.source;
      reserve(used, `attempt:${workflowRunId}:${taskId}:${retryCount}`);
      const baseline = await acquire(session, "baseline");
      if (prepareMockAcquisition(input)?.digest !== request.digest) throw new Stop("rejected", "IDENTITY_MISMATCH");
      const candidate = await acquire(session, "candidate");
      if (prepareMockAcquisition(input)?.digest !== request.digest) throw new Stop("rejected", "IDENTITY_MISMATCH");
      const assessment = evaluateMockSonar(plan, { kind: "mock-sonar-pair/v1", project, baseline, candidate });
      access.guard();
      return { ...offline, state: "evaluated", assessment };
    } catch (error) {
      const failure = error instanceof Stop ? error : new Stop("rejected", "INVALID_EVIDENCE");
      return { ...offline, state: failure.state, reason: failure.reason };
    }
  };
}
