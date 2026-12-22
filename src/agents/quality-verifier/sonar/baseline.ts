import { isDeepStrictEqual } from "node:util";
import { bounded } from "../../../workflow/limits.js";
import { reviewedBaseline } from "../project/backend-profile.js";
import { isDigest } from "../project/policy.js";
import { authorizeBaseline, type BaselineAuthority } from "./authorization.js";
import { claimBaseline } from "./claims.js";
import { validateSourceManifest, type SourceManifest } from "../shared/manifest.js";
import { canonicalDigest, fields, identifier, inventory, timestamp } from "./binding.js";
import { invocation, stagedFiles, submittedTask, superviseBaseline, type MockScannerSupervisor,
  type ScannerExit, type ScannerInvocation, type ScannerStage, type SupervisionFailure } from "./controlled.js";
import type { MockAnalysis } from "./evidence.js";
import { matchesHandoff, withBaselineSource, type MockHandoffHost } from "./handoff.js";
import type { MockClock, MockCommand } from "./lifecycle.js";
import { matchesRead } from "./main-context.js";
import { profile, verificationDestination, type ScannerPins } from "./scanner.js";
import { checkHead, collect, type Capture, type EvidenceTransport } from "./transport.js";

/** Independent host review. No checkout path, candidate, repair attempt, project receipt or credential. */
export interface BaselineReview {
  readonly operationId: string;
  readonly repository: "shadow0378/codeguardian-ai";
  readonly baseCommit: string;
  readonly manifest: SourceManifest;
  readonly destination: MockAnalysis["destination"];
  readonly target: Pick<MockAnalysis["target"], "rule" | "filePath" | "line" | "occurrenceDigest">;
  readonly buildMarker: boolean;
  readonly notBefore: number;
  readonly expiresAt: number;
}

export interface MockBaselineApproval {
  readonly kind: "mock-baseline-approval/v1";
  readonly scope: "observe-baseline-once";
  readonly requestDigest: string;
}

/** The reviewed manifest is an expectation. Only the sealed stage supplies actual bytes. */
export function prepareBaseline(review: BaselineReview, pins: ScannerPins) {
  try {
    if (!fields(review, "operationId", "repository", "baseCommit", "manifest", "destination", "target", "buildMarker",
      "notBefore", "expiresAt")) return;
    const { operationId, repository, baseCommit, manifest, target, buildMarker, notBefore, expiresAt } = review;
    if (!identifier(operationId) || repository !== "shadow0378/codeguardian-ai" || typeof baseCommit !== "string" ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit) || typeof buildMarker !== "boolean" ||
        !Number.isSafeInteger(notBefore) || !Number.isSafeInteger(expiresAt) || expiresAt <= notBefore ||
        expiresAt - notBefore > 3_600_000 || !fields(target, "rule", "filePath", "line", "occurrenceDigest") ||
        target.rule !== "typescript:S7773" || target.filePath !== "src/agents/task-planner/policy.ts" ||
        !Number.isSafeInteger(target.line) || target.line < 1 || !isDigest(target.occurrenceDigest)) return;
    if (!fields(manifest, "kind", "inventoryDigest", "files", "digest") || manifest.kind !== "source-manifest/v1" ||
        !isDigest(manifest.digest) || !Array.isArray(manifest.files) || manifest.files.length > 4096) return;
    const file = manifest.files.find(entry => entry.path === target.filePath);
    if (!file || !isDigest(file.digest)) return;
    const destination = verificationDestination(pins, manifest.inventoryDigest);
    if (!isDeepStrictEqual(destination, review.destination)) return;
    const request = { kind: "mock-baseline-request/v1", scope: "observe-baseline-once", operationId, repository,
      baseCommit, provenance: "immutable-git-export/v1", manifestDigest: manifest.digest, fileHash: file.digest,
      target: Object.freeze({ ...target }), destination, buildMarker, notBefore, expiresAt } as const;
    const requestDigest = canonicalDigest(request);
    const operationDigest = canonicalDigest({ requestDigest, phase: "baseline" });
    const buildString = buildMarker ? operationDigest : null;
    const digest = canonicalDigest({ kind: "baseline-scanner-input/v1", requestDigest, profile, buildString });
    return Object.freeze({ ...request, requestDigest, operationDigest, buildString, digest });
  } catch {
    return undefined;
  }
}

export type BaselineRequest = NonNullable<ReturnType<typeof prepareBaseline>>;
type BaselineAnalysis = Omit<MockAnalysis, "target" | "otherFindings"> & {
  readonly target: MockAnalysis["target"] | null;
  readonly buildString: string | null;
};

// Local synthetic projections, not a scanner installation, staging implementation or Cloud schema.
export interface MockBaselineStage extends Pick<ScannerStage, "readAll" | "scannerDigest" | "dispose"> {
  readonly provenance: { readonly kind: "immutable-git-export/v1"; readonly repository: string; readonly baseCommit: string };
  simulate(spec: ScannerInvocation, signal: AbortSignal): Promise<ScannerExit>;
}

export interface MockBaselineHost {
  readonly mode: "simulated-baseline-only/v1";
  readonly pins: ScannerPins;
  open(request: BaselineRequest, signal: AbortSignal): MockBaselineStage;
  readonly transport: EvidenceTransport<BaselineAnalysis>;
}

const offline = { kind: "mock-baseline-observation/v1", verified: false, externalConfirmation: false,
  candidateAnalyzed: false, repairVerified: false } as const;
type Failure = SupervisionFailure | "disabled" | "claim-unavailable" | "invalid-request" | "unauthorized" | "expired" | "replayed" | "cancelled" |
  "source-rejected" | "unsupported-configuration" | "analysis-failed" |
  "attribution-unavailable" | "incomplete-evidence" | "inconsistent-scope";
export type BaselineResult = typeof offline & (
  | { readonly state: Failure }
  | { readonly state: "target-observed" | "target-absent"; readonly requestDigest: string; readonly taskId: string;
      readonly analysisId: string; readonly issueKey: string | null; readonly qualityGate: MockAnalysis["qualityGate"];
      readonly evidenceDigest: string }
);

function measure(stage: MockBaselineStage, request: BaselineRequest, expected: SourceManifest) {
  const origin = stage.provenance;
  if (!fields(origin, "kind", "repository", "baseCommit") || origin.kind !== request.provenance ||
      origin.repository !== request.repository || origin.baseCommit !== request.baseCommit ||
      stage.scannerDigest !== request.destination.scannerDigest) return false;
  try {
    const paths = expected.files.map(file => file.path);
    const measured = validateSourceManifest(paths, stagedFiles(stage, paths.length), expected);
    return measured.digest === request.manifestDigest;
  } catch {
    // A failed remeasurement rejects the source even when a submitted task still needs reconciliation.
    return false;
  }
}

function stopped(state: Failure) {
  return { ...offline, state };
}

interface Observation {
  readonly command: Extract<MockCommand, { action: "retrieve" }>;
  readonly previous: string | null;
  readonly submitted: number;
  readonly completed: number;
}

function evaluate(request: BaselineRequest, observation: Observation, capture: Capture<BaselineAnalysis>, now: number): BaselineResult {
  const { command, previous, submitted, completed } = observation;
  const { taskId, analysisId, operationDigest } = command;
  if (!fields(capture, "status", "operationDigest", "snapshot", "analysis", "pageCount", "pages") ||
      capture.operationDigest !== operationDigest) return stopped("attribution-unavailable");
  const { analysis, snapshot } = capture;
  if (!fields(analysis, "kind", "bindingDigest", "phase", "destination", "revision", "treeDigest", "fileHash", "taskId",
      "analysisId", "startedAt", "completedAt", "scannerExitCode", "taskStatus", "complete", "fileAnalyzed", "ruleActive",
      "target", "otherFindingCount", "qualityGate", "buildString") || analysis.kind !== "mock-sonar-analysis/v1" ||
      analysis.phase !== "baseline" || analysis.bindingDigest !== request.requestDigest || analysis.taskId !== taskId ||
      analysis.analysisId !== analysisId || analysis.buildString !== request.buildString ||
      !timestamp(analysis.startedAt) || !timestamp(analysis.completedAt) || analysis.startedAt > analysis.completedAt ||
      Date.parse(analysis.startedAt) < submitted || Date.parse(analysis.completedAt) > completed ||
      !matchesRead(snapshot, command, request.digest, analysis.target === null ? 0 : 1, analysis.completedAt, now) ||
      snapshot.previousAnalysisId !== previous) return stopped("attribution-unavailable");
  if (!isDeepStrictEqual(analysis.destination, request.destination) || analysis.revision !== request.baseCommit ||
      analysis.treeDigest !== request.manifestDigest || analysis.fileHash !== request.fileHash ||
      analysis.fileAnalyzed !== true || analysis.ruleActive !== true) return stopped("inconsistent-scope");
  const findings = collect(capture, analysisId);
  if (!inventory(findings) || findings.includes(request.target.occurrenceDigest) || analysis.complete !== true ||
      analysis.scannerExitCode !== 0 || analysis.taskStatus !== "success" ||
      !["passed", "failed", "unknown"].includes(analysis.qualityGate)) return stopped("incomplete-evidence");
  const { target } = analysis;
  if (target !== null && (!fields(target, "key", "rule", "filePath", "line", "occurrenceDigest", "status") ||
      !identifier(target.key) || target.status !== "open" || target.rule !== request.target.rule ||
      target.filePath !== request.target.filePath || target.line !== request.target.line ||
      target.occurrenceDigest !== request.target.occurrenceDigest)) return stopped("attribution-unavailable");
  return { ...offline, state: target === null ? "target-absent" : "target-observed", requestDigest: request.requestDigest,
    taskId, analysisId, issueKey: target?.key ?? null, qualityGate: analysis.qualityGate,
    evidenceDigest: canonicalDigest({ operationDigest, snapshot, analysis, findings }) };
}

/** Original simulation fixtures only. Mock approvals cannot enter the authorized handoff. */
export function createBaselineObserver(clock: MockClock, host?: MockBaselineHost | MockHandoffHost) {
  const observe = observer(clock, host);
  return (review: BaselineReview, approval?: MockBaselineApproval, cancel?: AbortSignal) => observe(review, approval, cancel);
}

export interface SupervisedHandoffHost extends MockHandoffHost {
  readonly supervisor: MockScannerSupervisor;
}

interface Admission {
  readonly authority: BaselineAuthority;
  readonly supervisor: MockScannerSupervisor;
  claim?: ReturnType<typeof claimBaseline>;
  attempted?: boolean;
  executionDigest?: string;
  unconfirmed?: "termination-unconfirmed" | "cleanup-unconfirmed";
}

// Raw scanner and service identifiers stay inside the observer, even on success.
export type SupervisedResult = typeof offline & ({ readonly state: Failure } | {
  readonly state: "target-observed" | "target-absent";
  readonly requestDigest: string;
  readonly executionDigest: string;
  readonly evidenceDigest: string;
  readonly qualityGate: MockAnalysis["qualityGate"];
});

/** Trusted host entry point. Still simulation only; no candidate, credential, process or network capability. */
export function createAuthorizedBaselineObserver(clock: MockClock, host: SupervisedHandoffHost, authority: BaselineAuthority) {
  const observe = observer(clock, host);
  return async (review: BaselineReview, cancel?: AbortSignal): Promise<SupervisedResult> => {
    if (host?.mode !== "simulated-baseline-handoff/v1" || !authority) return stopped("unauthorized");
    const { supervisor } = host;
    if (supervisor?.mode !== "simulated-scanner-supervisor/v1" || typeof supervisor.prepare !== "function" ||
        typeof supervisor.stopAndReap !== "function" || typeof supervisor.cleanup !== "function") return stopped("disabled");
    const admission: Admission = { authority, supervisor };
    const result = await observe(review, undefined, cancel, admission);
    const { claim, executionDigest, unconfirmed } = admission;
    const blocked = unconfirmed || admission.attempted || result.state === "cleanup-unconfirmed";
    try {
      if (!unconfirmed && claim && executionDigest && "evidenceDigest" in result) {
        claim.finish("complete");
        return { ...offline, state: result.state, qualityGate: result.qualityGate, requestDigest: result.requestDigest,
          executionDigest, evidenceDigest: canonicalDigest({ executionDigest, captureDigest: result.evidenceDigest }) };
      }
      claim?.finish(blocked ? "blocked" : "failed");
    } catch {
      return stopped("claim-unavailable"); // Never publish without a durable terminal transition.
    }
    return stopped(unconfirmed ?? ("evidenceDigest" in result ? "incomplete-evidence" : result.state));
  };
}

function observer(clock: MockClock, host?: MockBaselineHost | MockHandoffHost) {
  const operations = new Set<string>();
  const tasks = new Set<string>();
  const analyses = new Set<string>();
  let active = false;
  let uncertain = false;
  let cleanupFailed = false;
  return async function observe(review: BaselineReview, approval?: MockBaselineApproval,
                                cancel?: AbortSignal, admission?: Admission): Promise<BaselineResult> {
    if (host?.mode !== "simulated-baseline-only/v1" && host?.mode !== "simulated-baseline-handoff/v1") return stopped("disabled");
    const request = prepareBaseline(review, host.pins);
    if (!request) return stopped("invalid-request");
    if (!admission && (!approval || !fields(approval, "kind", "scope", "requestDigest") || approval.kind !== "mock-baseline-approval/v1" ||
        approval.scope !== request.scope || approval.requestDigest !== request.requestDigest)) return stopped("unauthorized");
    if (active || operations.has(request.operationId)) return stopped("replayed");
    if (cleanupFailed) return stopped("cleanup-unconfirmed");
    if (uncertain) return stopped("submission-uncertain");
    active = true;
    const { operationDigest, destination, expiresAt } = request;
    const operation = { phase: "baseline", operationDigest } as const;
    let last = request.notBefore;
    let failure: Failure = "attribution-unavailable";
    let timer: AbortSignal | undefined;
    try {
      timer = clock.until(expiresAt);
      const signal = cancel ? AbortSignal.any([timer, cancel]) : timer;
      function guard() {
        signal.throwIfAborted();
        const now = clock.now();
        if (!Number.isSafeInteger(now) || now < last || now >= expiresAt) {
          failure = "expired";
          throw new Error("Inactive baseline lease");
        }
        last = now;
        return now;
      }
      guard();
      if (!admission) operations.add(request.operationId);
      failure = "source-rejected";
      const manifest = admission ? reviewedBaseline(review.manifest) : review.manifest;
      if (host.mode === "simulated-baseline-handoff/v1" && !matchesHandoff(host, request, manifest)) {
        return stopped("source-rejected");
      }
      if (admission) {
        failure = "unauthorized";
        if (!await authorizeBaseline(admission.authority, request, signal)) return stopped(failure);
        guard();
        failure = "claim-unavailable";
        admission.claim = claimBaseline(admission.authority.store, request.operationId, request.requestDigest);
        if (!admission.claim) return stopped("replayed");
        operations.add(request.operationId);
        guard();
      }
      failure = "attribution-unavailable";
      const { transport } = host;
      const head = Object.freeze({ ...operation, action: "submit" } as const);
      const previous = await bounded(signal, () => checkHead(transport, head, destination, signal));
      guard();
      if (previous === undefined) return stopped("unsupported-configuration");
      failure = "source-rejected";
      const inspect = async (stage: MockBaselineStage, activeSignal: AbortSignal): Promise<BaselineResult> => {
        let submitted = 0;
        let taskId: string | undefined;
        try {
          if (!measure(stage, request, manifest)) return stopped("source-rejected");
          const spec = invocation("baseline", request.buildString ?? undefined);
          const simulate = (active: AbortSignal) => {
            active.throwIfAborted();
            submitted = guard();
            uncertain = true;
            failure = "submission-uncertain";
            return stage.simulate(spec, active);
          };
          if (admission) {
            const { claim } = admission;
            if (!claim) return stopped("claim-unavailable");
            guard();
            const outcome = await superviseBaseline(admission.supervisor, clock, request, spec, activeSignal, active => {
              // Once launch is entered, even a last-moment mismatch must preserve the destination barrier.
              admission.attempted = true;
              claim.check();
              if (!measure(stage, request, manifest)) throw new Error("Invalid scanner source");
              return simulate(active);
            });
            if (typeof outcome === "string") {
              if (outcome === "termination-unconfirmed" || outcome === "cleanup-unconfirmed") admission.unconfirmed = outcome;
              return stopped(outcome);
            }
            guard();
            taskId = outcome.taskId;
            admission.executionDigest = outcome.executionDigest;
            if (!claim.reserve("task", taskId)) return stopped("replayed");
          } else {
            const exit = await bounded(activeSignal, () => simulate(activeSignal));
            guard();
            taskId = submittedTask(exit, operationDigest, request);
          }
          if (!taskId || tasks.has(taskId)) return stopped("submission-uncertain");
          tasks.add(taskId);
          if (!measure(stage, request, manifest)) return stopped("source-rejected");
        } finally {
          if (stage.dispose() !== "disposed") throw new Error("Unconfirmed cleanup");
        }
        guard();
        failure = "attribution-unavailable";
        const poll = Object.freeze({ ...operation, action: "poll", taskId } as const);
        let processing = false;
        for (let i = 0; i < 5; i++) {
          const task = await bounded(activeSignal, () => transport.poll(poll, destination, activeSignal));
          const completed = guard();
          if (!("reply" in task) || !fields(task, "destination", "reply") || !isDeepStrictEqual(task.destination, destination)) {
            return stopped("attribution-unavailable");
          }
          const { reply } = task;
          if (reply.operationDigest !== operationDigest || reply.taskId !== taskId) return stopped("attribution-unavailable");
          if (reply.status === "completed") {
            const { analysisId } = reply;
            if (!fields(reply, "operationDigest", "status", "taskId", "analysisId") || !identifier(analysisId) ||
                analysisId === previous || analyses.has(analysisId)) return stopped("attribution-unavailable");
            if (admission && !admission.claim?.reserve("analysis", analysisId)) return stopped("replayed");
            analyses.add(analysisId);
            uncertain = false;
            const command = Object.freeze({ ...operation, action: "retrieve", taskId, analysisId } as const);
            const capture = await bounded(activeSignal, () => transport.capture(command, destination, activeSignal));
            const now = guard();
            if (capture.status !== "synthetic-capture/v1") return stopped("attribution-unavailable");
            const result = evaluate(request, { command, previous, submitted, completed }, capture, now);
            guard();
            return result;
          }
          if (!fields(reply, "operationDigest", "status", "taskId")) return stopped("attribution-unavailable");
          if (reply.status === "failed" || reply.status === "cancelled") {
            uncertain = false;
            return stopped(reply.status === "failed" ? "analysis-failed" : "cancelled");
          }
          if (reply.status === "processing") processing = true;
          else if (reply.status !== "pending" || processing) return stopped("attribution-unavailable");
        }
        return stopped("incomplete-evidence");
      };
      if (host.mode === "simulated-baseline-only/v1") {
        if (admission) return stopped("unauthorized");
        return await inspect(host.open(request, signal), signal);
      }
      const result = await withBaselineSource(host, request, manifest, signal, (stage, lease) =>
        inspect(stage, lease).catch(() => stopped(failure)));
      if (result === "cleanup-unconfirmed") {
        cleanupFailed = true;
        return stopped(result);
      }
      guard();
      return typeof result === "string" ? stopped(result) : result;
    } catch {
      return stopped(cancel?.aborted ? "cancelled" : timer?.aborted ? "expired" : failure);
    } finally {
      active = false;
    }
  };
}
