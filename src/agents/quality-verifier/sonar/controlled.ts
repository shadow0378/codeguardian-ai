import { randomUUID } from "node:crypto";
import { bounded, deadline } from "../../../workflow/limits.js";
import { sha256 } from "../../code-repair/workspace.js";
import type { ProcessObservation } from "../project/backend-evidence.js";
import type { BaselineRequest } from "./baseline.js";
import { createSourceManifest, type SourceFile } from "../shared/manifest.js";
import type { MockAcquisitionInput, MockApproval } from "./acquisition.js";
import { canonicalDigest, fields, identifier } from "./binding.js";
import type { MockAcquisitionResult, MockClock, MockCommand } from "./lifecycle.js";
import { createMockScannerAcquirer, type MockScannerReply } from "./main-context.js";
import { profile, type ScannerPair, type ScannerPins } from "./scanner.js";
import { checkHead, readEvidence, type EvidenceTransport } from "./transport.js";

type Descriptor = ScannerPair["baseline"];
type Submission = Extract<MockCommand, { action: "submit" }>;

/** A fixed, private runner layout. These are not paths in the host checkout. */
const executable = "/opt/verification/bin/sonar-scanner";
const scannerLimitMs = 120_000;
export function invocation(phase: Descriptor["phase"], buildString?: string) {
  if (phase !== "baseline" && phase !== "candidate") throw new TypeError("Invalid scanner phase");
  const root = `/isolated/${phase}`;
  const args = Object.entries(profile.properties).map(([key, value]) => `-D${key}=${value}`);
  if (buildString !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(buildString)) throw new TypeError("Invalid operation marker");
    args.push(`-Dsonar.buildString=${buildString}`);
  }
  return Object.freeze({ executable, args: Object.freeze(args), shell: false, cwd: `${root}/source`,
    outputRoot: `${root}/output`, stdio: "ignore", inheritEnvironment: false, downloads: false } as const);
}
export type ScannerInvocation = ReturnType<typeof invocation>;

/** Local projections only. Never parse stdout or follow a task URL supplied by a scanner. */
export interface ScannerExit {
  readonly exitCode: number;
  readonly metadata?: { readonly operationDigest: string; readonly inputDigest: string; readonly organization: string;
    readonly project: string; readonly taskId: string };
}

/** One private, sealed export. The owner must retain control even if startup throws. */
export interface ScannerStage {
  readonly scannerDigest: string;
  readAll(): readonly (SourceFile & { readonly kind: "file"; readonly links: 1 })[];
  start(spec: ScannerInvocation, environment: Readonly<{ SONAR_TOKEN: string }>, signal: AbortSignal): Promise<ScannerExit>;
  // Synchronous supervisor operation: stop/reap the whole tree before discarding both mounts. Idempotent.
  dispose(): "disposed";
}

export interface MockCredentialGrant {
  readonly kind: "mock-scanner-credential-grant/v1";
  readonly requestDigest: string;
}

export interface OfflineScannerHost {
  readonly mode: "simulated-scanner-only/v1";
  readonly pins: ScannerPins;
  open(spec: ScannerInvocation, files: readonly SourceFile[],
       correlation: Readonly<{ operationDigest: string; inputDigest: string }>): ScannerStage;
  readonly credentials: { obtain(input: Descriptor, signal: AbortSignal): Promise<string | undefined> };
  readonly transport: EvidenceTransport;
}

export function stagedFiles(stage: Pick<ScannerStage, "readAll">, expectedCount: number) {
  const entries = stage.readAll();
  if (!Array.isArray(entries) || entries.length !== expectedCount) throw new TypeError("Invalid scanner inventory");
  return entries.map(entry => {
    if (!fields(entry, "kind", "links", "path", "bytes") || entry.kind !== "file" || entry.links !== 1) {
      throw new TypeError("Unsupported scanner entry");
    }
    return { path: entry.path, bytes: entry.bytes };
  });
}

function measured(stage: ScannerStage, inventory: readonly string[], input: Descriptor) {
  return stage.scannerDigest === input.destination.scannerDigest &&
    createSourceManifest(inventory, stagedFiles(stage, inventory.length)).digest === input.manifestDigest;
}

export function submittedTask(result: ScannerExit, operationDigest: string,
                              input: Pick<Descriptor, "digest" | "destination">) {
  if (!fields(result, "exitCode", "metadata") || result.exitCode !== 0) return;
  const receipt = result.metadata;
  if (receipt && fields(receipt, "operationDigest", "inputDigest", "organization", "project", "taskId") &&
      receipt.operationDigest === operationDigest && receipt.inputDigest === input.digest &&
      receipt.organization === input.destination.organization && receipt.project === input.destination.project &&
      identifier(receipt.taskId)) return receipt.taskId;
}

/** A private supervisor sees correlation data only. No source reader, environment, paths or execution hook. */
interface Execution {
  readonly kind: "offline-scanner-execution/v1";
  readonly challenge: string;
  readonly requestDigest: string;
  readonly invocationDigest: string;
  readonly executionDigest: string;
  readonly operationDigest: string;
  readonly inputDigest: string;
  readonly scannerDigest: string;
  readonly manifestDigest: string;
  readonly baseCommit: string;
  readonly budgetMs: number;
}

export interface MockScannerSupervisor {
  readonly mode: "simulated-scanner-supervisor/v1";
  prepare(input: Execution, signal: AbortSignal): Promise<{ executionDigest: string; scannerDigest: string }>;
  // Must also stop partially initialized work. Null observation is valid only if nothing started.
  stopAndReap(input: Execution, signal: AbortSignal): Promise<{
    executionDigest: string; reaped: boolean; observation: ProcessObservation | null; taskId: string | null;
  }>;
  cleanup(input: Execution, signal: AbortSignal): Promise<{ executionDigest: string; disposed: boolean }>;
}

export type SupervisionFailure = "preparation-rejected" | "submission-uncertain" | "scanner-timeout" |
  "termination-unconfirmed" | "cleanup-unconfirmed";

type Reaping = Awaited<ReturnType<MockScannerSupervisor["stopAndReap"]>>;

function confirmedStop(receipt: Reaping, started: boolean) {
  const observed = receipt.observation;
  if (!started) return observed === null && receipt.taskId === null;
  return observed !== null && fields(observed, "startedAtMs", "endedAtMs", "termination", "exitCode", "signal", "timedOut", "cancelled") &&
    Number.isSafeInteger(observed.startedAtMs) && Number.isSafeInteger(observed.endedAtMs) &&
    observed.startedAtMs >= 0 && observed.startedAtMs <= observed.endedAtMs &&
    typeof observed.cancelled === "boolean" && typeof observed.timedOut === "boolean" &&
    ((observed.termination === "exit" && Number.isSafeInteger(observed.exitCode) && observed.signal === null) ||
      (observed.termination === "signal" && observed.exitCode === null && identifier(observed.signal)));
}

// Independent of the cancelled execution lease. Never release a supervisor's resources on an unconfirmed stop.
async function finishScanner(supervisor: MockScannerSupervisor, input: Execution, clock: MockClock, started: boolean):
  Promise<Reaping | "termination-unconfirmed" | "cleanup-unconfirmed"> {
  const grace = deadline(2_000);
  let failure: "termination-unconfirmed" | "cleanup-unconfirmed" = "termination-unconfirmed";
  try {
    const end = clock.now() + 2_000;
    const signal = AbortSignal.any([grace.signal, clock.until(end)]);
    const receipt = await bounded(signal, () => supervisor.stopAndReap(input, signal));
    if (clock.now() >= end || !fields(receipt, "executionDigest", "reaped", "observation", "taskId") ||
        receipt.executionDigest !== input.executionDigest || receipt.reaped !== true ||
        !confirmedStop(receipt, started)) {
      return failure;
    }
    const snapshot = structuredClone(receipt);
    failure = "cleanup-unconfirmed";
    const cleanup = await bounded(signal, () => supervisor.cleanup(input, signal));
    if (clock.now() >= end || !fields(cleanup, "executionDigest", "disposed") ||
        cleanup.executionDigest !== input.executionDigest || cleanup.disposed !== true) return failure;
    return snapshot;
  } catch {
    return failure;
  } finally {
    grace.close();
  }
}

/** Called only inside the authorized handoff. The scanner double cannot attest its own exit or disposal. */
export async function superviseBaseline(supervisor: MockScannerSupervisor, clock: MockClock, request: BaselineRequest,
  spec: ScannerInvocation, signal: AbortSignal, simulate: (active: AbortSignal) => Promise<ScannerExit>):
  Promise<SupervisionFailure | { taskId: string; executionDigest: string }> {
  const origin = clock.now();
  const budgetMs = Math.min(scannerLimitMs, request.expiresAt - origin);
  if (signal.aborted || !Number.isSafeInteger(origin) || origin < request.notBefore || budgetMs <= 0) return "scanner-timeout";
  const binding = { kind: "offline-scanner-execution/v1", challenge: randomUUID(), requestDigest: request.requestDigest,
    invocationDigest: sha256(JSON.stringify(spec)), operationDigest: request.operationDigest, inputDigest: request.digest,
    scannerDigest: request.destination.scannerDigest, manifestDigest: request.manifestDigest, baseCommit: request.baseCommit, budgetMs } as const;
  const input = Object.freeze({ ...binding, executionDigest: canonicalDigest(binding) });
  const end = origin + budgetMs;
  const revoke = new AbortController();
  const timer = clock.until(end);
  const budget = deadline(budgetMs, signal);
  const active = AbortSignal.any([budget.signal, timer, revoke.signal]);
  let launchOffset: number | undefined;
  let taskId: string | undefined;
  let timedOut = false;
  try {
    const prepared = await bounded(active, () => supervisor.prepare(input, active));
    const now = clock.now();
    if (fields(prepared, "executionDigest", "scannerDigest") && prepared.executionDigest === input.executionDigest &&
        prepared.scannerDigest === input.scannerDigest && Number.isSafeInteger(now) && now >= origin && now < end) {
      const exit = await bounded(active, () => {
        launchOffset = now - origin;
        return simulate(active);
      });
      taskId = submittedTask(exit, input.operationDigest, request);
    }
  } catch {
    // Even a rejected start may have submitted. Never return raw errors or retry.
  } finally {
    timedOut = timer.aborted || (budget.signal.aborted && !signal.aborted);
    revoke.abort();
    budget.close();
  }
  const receipt = await finishScanner(supervisor, input, clock, launchOffset !== undefined);
  if (typeof receipt === "string") return receipt;
  const elapsed = clock.now() - origin;
  if (timedOut || elapsed >= budgetMs || receipt.observation?.timedOut === true) return "scanner-timeout";
  if (launchOffset === undefined) return "preparation-rejected";
  const observed = receipt.observation;
  if (signal.aborted || !taskId || receipt.taskId !== taskId || !observed || observed.cancelled ||
      observed.termination !== "exit" || observed.exitCode !== 0 || observed.startedAtMs < launchOffset ||
      observed.endedAtMs > elapsed) return "submission-uncertain";
  return { taskId, executionDigest: input.executionDigest };
}

async function launch(host: OfflineScannerHost, source: MockAcquisitionInput, command: Submission,
                      input: Descriptor, signal: AbortSignal): Promise<MockScannerReply> {
  const { operationDigest, phase } = command;
  const invalid = { operationDigest, status: "not-started", reason: "SCANNER_INPUT_REJECTED" } as const;
  const ambiguous = { operationDigest, status: "ambiguous" } as const;
  const spec = invocation(input.phase);
  let stage: ScannerStage | undefined;
  let started = false;
  try {
    signal.throwIfAborted();
    // Recheck sizes, entry shapes and paths after asynchronous preflight, before copying or staging.
    const original = source[phase].files;
    if (createSourceManifest(source.inventory, original).digest !== input.manifestDigest) return invalid;
    const inventory = [...source.inventory];
    const files = original.map(({ path, bytes }) => ({ path, bytes: new Uint8Array(bytes) }));
    const sealed = host.open(spec, files, Object.freeze({ operationDigest, inputDigest: input.digest }));
    stage = sealed;
    if (!measured(sealed, inventory, input)) return invalid;
    const credential = await bounded(signal, () => host.credentials.obtain(input, signal)).catch(() => undefined);
    if (typeof credential !== "string" || !credential || credential.length > 4096 || /[\s\x00-\x1f\x7f]/.test(credential)) {
      return { operationDigest, status: "not-started", reason: "CREDENTIAL_UNAVAILABLE" };
    }
    if (!measured(sealed, inventory, input)) return invalid;
    const result = await bounded(signal, () => {
      started = true;
      return sealed.start(spec, Object.freeze({ SONAR_TOKEN: credential }), signal);
    });
    const taskId = submittedTask(result, operationDigest, input);
    if (!taskId || taskId.includes(credential) || !measured(sealed, inventory, input)) return ambiguous;
    return { operationDigest, status: "submitted", taskId };
  } catch {
    return started ? ambiguous : invalid;
  } finally {
    if (stage && stage.dispose() !== "disposed") throw new Error("Scanner cleanup unconfirmed");
  }
}

interface Session {
  readonly source: MockAcquisitionInput;
  previous?: string | null;
  baselineId?: string;
}

/** One local simulation owner. No ambient host, live mode, credential lookup or production verdict. */
export function createControlledScanner(clock: MockClock, host?: OfflineScannerHost) {
  let active: Session | undefined;
  const acquire = createMockScannerAcquirer({
    kind: "simulated-main-scanner/v1",
    async respond(command, input, signal) {
      const session = active;
      const { operationDigest, phase } = command;
      if (!session || !host) return { operationDigest, status: "unavailable" };
      const { destination } = input;
      const { transport } = host;
      if (command.action === "submit") {
        const budget = deadline(scannerLimitMs, signal);
        try {
          const previous = await bounded(budget.signal, () => checkHead(transport, command, destination, budget.signal))
            .catch(() => undefined);
          if (previous === undefined || (phase === "candidate" && previous !== session.baselineId)) {
            return { operationDigest, status: "not-started", reason: "CAPABILITY_UNAVAILABLE" };
          }
          session.previous = previous;
          return await launch(host, session.source, command, input, budget.signal);
        } finally {
          budget.close();
        }
      }
      if (session.previous === undefined) return { operationDigest, status: "unavailable" };
      const reply = await readEvidence(transport, command, destination, session.previous, signal);
      if (command.action === "retrieve" && phase === "baseline" && reply.status === "evidence") {
        session.baselineId = command.analysisId;
      }
      return reply;
    }
  }, clock);

  return async function run(source: MockAcquisitionInput, approval?: MockApproval, grant?: MockCredentialGrant,
                            cancel?: AbortSignal): Promise<MockAcquisitionResult> {
    const rejected = { kind: "mock-sonar-acquisition/v1", verified: false, externalConfirmation: false,
      trace: [], state: "rejected" } as const;
    if (active) return { ...rejected, reason: "DUPLICATE" };
    if (host?.mode !== "simulated-scanner-only/v1" || !approval || !grant || !fields(grant, "kind", "requestDigest") ||
        grant.kind !== "mock-scanner-credential-grant/v1" || grant.requestDigest !== approval.requestDigest) {
      return { ...rejected, reason: "AUTHORIZATION_REQUIRED" };
    }
    active = { source };
    try {
      return await acquire(source, host.pins, approval, cancel);
    } finally {
      active = undefined;
    }
  };
}
