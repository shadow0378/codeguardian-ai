import { bounded, deadline } from "../../../workflow/limits.js";
import { createSourceManifest, type SourceFile } from "../shared/manifest.js";
import type { MockAcquisitionInput, MockApproval } from "./acquisition.js";
import { fields, identifier } from "./binding.js";
import type { MockAcquisitionResult, MockClock, MockCommand } from "./lifecycle.js";
import { createMockScannerAcquirer, type MockScannerReply } from "./main-context.js";
import { profile, type ScannerPair, type ScannerPins } from "./scanner.js";
import { checkHead, readEvidence, type EvidenceTransport } from "./transport.js";

type Descriptor = ScannerPair["baseline"];
type Submission = Extract<MockCommand, { action: "submit" }>;

/** A fixed, private runner layout. These are not paths in the host checkout. */
const executable = "/opt/verification/bin/sonar-scanner";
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
        const budget = deadline(120_000, signal);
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
