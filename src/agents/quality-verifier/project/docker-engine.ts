import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { deadline } from "../../../workflow/limits.js";
import { confinement, imageLabels, sourceHashes, type VerificationImage } from "./docker-profile.js";
import type { ExecutionRequest, ExecutionResult } from "./evidence.js";
import { compareDigests as compareCodeUnits, isDigest } from "./policy.js";

export type Engine = (method: "GET" | "POST" | "DELETE", path: string, signal: AbortSignal,
  body?: object) => Promise<{ status: number; bytes: Buffer }>;
export type EngineProblem = "IMAGE_UNAVAILABLE" | "INVALID_IMAGE" | "UNSAFE_CONFIGURATION" | "DOCKER_UNAVAILABLE" |
  "CREATE_REJECTED" | "OWNERSHIP_MISMATCH" | "INFRASTRUCTURE_FAILURE" | "CLEANUP_UNCONFIRMED" |
  "INVALID_RESULTS" | "INCOMPLETE" | "TIMEOUT";
export class EngineError extends Error {
  constructor(readonly code: EngineProblem) { super(code); }
}

type Operation = "create" | "inspect" | "start" | "wait" | "exit" | "logs" | "locate" | "remove" | "confirm";
type Call = (operation: Operation, ...args: Parameters<Engine>) => ReturnType<Engine>;
type Step = { operation: Operation; status?: number };
const transportCodes = ["EACCES", "EPERM", "ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "ABORT_ERR"] as const;
type Failure = Step & { reason: EngineProblem; transport?: typeof transportCodes[number] };

// Never retain a request, daemon message, caller abort reason or socket path.
function failure(step: Step, error: unknown): Failure {
  const cause = error as NodeJS.ErrnoException | undefined;
  const transport = transportCodes.find(code => code === cause?.code);
  const connectFailed = cause?.syscall === "connect" && transport &&
    ["EACCES", "EPERM", "ENOENT", "ECONNREFUSED"].includes(transport);
  const reason = error instanceof EngineError ? error.code : connectFailed ? "DOCKER_UNAVAILABLE" : "INFRASTRUCTURE_FAILURE";
  return { ...step, reason, ...(transport && { transport }) };
}

export interface ContainerReceipt {
  readonly phase: ExecutionRequest["phase"];
  readonly treeDigest: string;
  readonly name: string;
  creation: "not-sent" | "rejected" | "uncertain" | "acknowledged";
  failure?: Failure | (Step & { reason: "ABORTED"; transport?: never });
  cleanupFailure?: Failure;
  removalStatus?: number;
  containerId?: string;
  imageId?: string;
  exitCode?: number;
  removed: boolean;
}

type RecordFields = Record<string, unknown>;
interface Inspection {
  Id: string; Image: string; Name: string; Mounts: unknown[];
  Config: RecordFields & { Labels: RecordFields; Env: string[] };
  HostConfig: RecordFields;
  State: { Status: string; Running: boolean; OOMKilled: boolean; Error: string; ExitCode: number };
}

function json<T>(response: Awaited<ReturnType<Engine>>, expected = 200): T {
  if (response.status !== expected) throw new EngineError("INFRASTRUCTURE_FAILURE");
  try {
    const value = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(response.bytes));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* Malformed JSON and invalid UTF-8 are both invalid Engine results. */ }
  throw new EngineError("INVALID_RESULTS");
}

function contains(actual: RecordFields, expected: RecordFields) {
  return Object.entries(expected).every(([key, value]) => isDeepStrictEqual(actual?.[key], value));
}
function empty(value: unknown) {
  return value == null || (Array.isArray(value) && !value.length);
}

export async function inspectImage(engine: Engine, image: VerificationImage, signal: AbortSignal) {
  const response = await engine("GET", `/images/${image.imageId}/json`, signal);
  if (response.status === 404) throw new EngineError("IMAGE_UNAVAILABLE");
  const { Id, Os, Architecture, Config } = json<{ Id: string; Os: string; Architecture: string;
    Config: { Labels: RecordFields; Volumes?: unknown; Env: string[] } }>(response);
  if (Id !== image.imageId || Os !== "linux" || Architecture !== "amd64" || Config?.Volumes != null ||
      !contains(Config?.Labels, imageLabels(image)) || !Array.isArray(Config.Env) ||
      !Config.Env.every(v => /^(?:PATH=\S+|NODE_VERSION=24\.18\.0|YARN_VERSION=\d+\.\d+\.\d+)$/.test(v))) {
    throw new EngineError("INVALID_IMAGE");
  }
}

const owner = "codeguardian.disposable";
function owned(info: Inspection, name: string, nonce: string) {
  return isDigest(info.Id) && info.Name === `/${name}` && info.Config?.Labels?.[owner] === nonce;
}

// Verify the daemon's effective configuration *before* starting any code.
function checkContainer(info: Inspection, receipt: ContainerReceipt, nonce: string, image: VerificationImage, payload: string) {
  const { HostConfig: required, Env, ...config } = confinement();
  const { Config: actual, HostConfig: applied } = info;
  const environment = actual.Env?.filter(value => !/^(?:NODE_VERSION=24\.18\.0|YARN_VERSION=\d+\.\d+\.\d+)$/.test(value));
  if (!owned(info, receipt.name, nonce) || info.Id !== receipt.containerId || info.Image !== image.imageId ||
      info.State.Status !== "created" || info.State.Running !== false || !contains(actual, { ...config, Cmd: [payload] }) ||
      !isDeepStrictEqual(environment?.sort(compareCodeUnits), Env.sort(compareCodeUnits)) || !contains(applied, required) ||
      !Array.isArray(info.Mounts) || info.Mounts.length || actual.Volumes != null ||
      !["Binds", "Mounts", "VolumesFrom", "Devices", "DeviceRequests", "CapAdd"].every(key => empty(applied[key])) ||
      applied.PidMode || applied.UsernsMode || applied.UTSMode) throw new EngineError("UNSAFE_CONFIGURATION");
  receipt.imageId = info.Image;
}

// Docker's non-TTY log stream multiplexes stdout/stderr in 8-byte frames.
// Only PID 1's single bounded JSON record is admissible, never a child log.
function measurements(bytes: Buffer, phase: ExecutionRequest["phase"], exitCode: number) {
  const invalid = new EngineError("INVALID_RESULTS");
  const frames: Buffer[] = [];
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 8 > bytes.length || bytes.readUInt32BE(offset) !== 0x01000000) throw invalid;
    const length = bytes.readUInt32BE(offset + 4);
    offset += 8;
    if (!length || offset + length > bytes.length || frames.length >= 64) throw invalid;
    frames.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  try {
    const data = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(frames)));
    const { hash, compilation, regression } = data;
    if (!isDeepStrictEqual(data, { hash, compilation, regression }) || hash !== sourceHashes[phase] ||
        exitCode !== (compilation.exitCode || regression.exitCode ? 1 : 0)) throw invalid;
    return { compilation, regression };
  } catch { throw invalid; }
}

// Deletion has its own deadline. Recover a lost create response by random name
// AND independent ownership label; never force-remove an unverified name.
async function dispose(call: Call, receipt: ContainerReceipt, nonce: string) {
  const cleanup = deadline(5_000);
  try {
    const response = await call("locate", "GET", `/containers/${receipt.containerId ?? receipt.name}/json`, cleanup.signal);
    if (response.status === 404) {
      // A missing random name cannot rule out a delayed commit of an interrupted create.
      if (receipt.containerId) return;
      throw new EngineError("CLEANUP_UNCONFIRMED");
    }
    const info = json<Inspection>(response);
    if (!owned(info, receipt.name, nonce) || (receipt.containerId && receipt.containerId !== info.Id)) {
      throw new EngineError("OWNERSHIP_MISMATCH");
    }
    receipt.containerId = info.Id;
    const path = `/containers/${info.Id}`;
    const removed = await call("remove", "DELETE", `${path}?force=1&v=1`, cleanup.signal);
    receipt.removalStatus = removed.status;
    if (![204, 404].includes(removed.status) || (await call("confirm", "GET", `${path}/json`, cleanup.signal)).status !== 404) {
      throw new EngineError("CLEANUP_UNCONFIRMED");
    }
  } finally { cleanup.close(); }
}

// A first Docker Desktop create took 10.9 s before headers. Allow 20 s while
// authorized, but at most 5 s to recover an ID after cancellation or grant expiry.
// Neither deadline authorizes a start; disposal has its own independent budget.
function createDeadline(active: AbortSignal) {
  const drain = new AbortController();
  const limit = deadline(20_000, drain.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => { timer = setTimeout(() => drain.abort(), 5_000); };
  active.addEventListener("abort", cancel, { once: true });
  return { signal: limit.signal, close() {
    active.removeEventListener("abort", cancel);
    clearTimeout(timer);
    limit.close();
  } };
}

export async function runContainer(engine: Engine, image: VerificationImage, request: ExecutionRequest, text: string,
                                   receipts: ContainerReceipt[], signal: AbortSignal): Promise<ExecutionResult> {
  signal.throwIfAborted();
  const { phase, treeDigest } = request;
  const startedAt = new Date().toISOString();
  const name = `codeguardian-${phase}-${randomUUID()}`;
  const nonce = randomUUID();
  const receipt: ContainerReceipt = { phase, treeDigest, name, creation: "uncertain", removed: false };
  receipts.push(receipt);
  let step: Step = { operation: "create" };
  const call: Call = async (operation, ...args) => {
    step = { operation };
    const response = await engine(...args);
    step.status = response.status;
    return response;
  };
  // Only the fixed, non-sensitive fixture is transported. No checkout, tar,
  // host directory, daemon socket or candidate-defined path crosses this boundary.
  const payload = Buffer.from(text).toString("base64");
  let outcome: ExecutionResult | { error: unknown };
  try {
    // A cancelled create can still commit in the daemon. Drain this bounded
    // operation, then check cancellation before start and remove the exact ID.
    const create = createDeadline(signal);
    try {
      const response = await call("create", "POST", `/containers/create?name=${name}`, create.signal,
        { ...confinement(), Image: image.imageId, Cmd: [payload], Labels: { [owner]: nonce } });
      // Only documented create rejections with a complete Engine error are definitive.
      // A 5xx, malformed reply or broken connection may still leave an owned container.
      if ([400, 404, 409].includes(response.status)) {
        const { message } = json<{ message?: unknown }>(response, response.status);
        if (typeof message !== "string" || !message) throw new EngineError("INVALID_RESULTS");
        receipt.creation = "rejected";
        throw new EngineError("CREATE_REJECTED");
      }
      if (response.status === 201) receipt.creation = "acknowledged";
      const { Id, Warnings } = json<{ Id: string; Warnings: unknown }>(response, 201);
      if (!isDigest(Id)) throw new EngineError("INVALID_RESULTS");
      receipt.containerId = Id;
      if (!empty(Warnings)) throw new EngineError("UNSAFE_CONFIGURATION");
      create.signal.throwIfAborted();
    } catch (error) {
      if (create.signal.aborted && !signal.aborted) throw new EngineError("TIMEOUT");
      throw error;
    } finally { create.close(); }
    signal.throwIfAborted();
    const path = `/containers/${receipt.containerId}`;
    const inspect = async (stage: "inspect" | "exit") => json<Inspection>(await call(stage, "GET", `${path}/json`, signal));
    checkContainer(await inspect("inspect"), receipt, nonce, image, payload);
    signal.throwIfAborted();
    if ((await call("start", "POST", `${path}/start`, signal)).status !== 204) throw new EngineError("INFRASTRUCTURE_FAILURE");
    const wait = json<{ StatusCode: number; Error?: unknown }>(await call("wait", "POST", `${path}/wait`, signal));
    const info = await inspect("exit");
    const state = info.State;
    if (!owned(info, name, nonce) || info.Id !== receipt.containerId || info.Image !== image.imageId ||
        state.Status !== "exited" || state.Running !== false || state.OOMKilled !== false || state.Error !== "" ||
        wait.Error || state.ExitCode !== wait.StatusCode) throw new EngineError("INFRASTRUCTURE_FAILURE");
    receipt.exitCode = state.ExitCode;
    if (state.ExitCode === 124) throw new EngineError("TIMEOUT");
    if (![0, 1].includes(state.ExitCode)) throw new EngineError("INFRASTRUCTURE_FAILURE");
    const logs = await call("logs", "GET", `${path}/logs?stdout=1&stderr=1`, signal);
    if (logs.status !== 200) throw new EngineError("INCOMPLETE");
    outcome = { request, status: "completed", startedAt, endedAt: new Date().toISOString(),
      ...measurements(logs.bytes, phase, state.ExitCode) };
  } catch (error) {
    // An abort reason is caller-controlled. It cannot establish a failed connect.
    if (signal.aborted && !(error instanceof EngineError)) {
      receipt.failure = { ...step, reason: "ABORTED" };
      outcome = { error };
    } else {
      receipt.failure = failure(step, error);
      if (step.operation === "create" && step.status === undefined && receipt.failure.reason === "DOCKER_UNAVAILABLE") {
        receipt.creation = "not-sent";
      }
      outcome = { error: new EngineError(receipt.failure.reason) };
    }
  } finally {
    if (receipt.creation === "uncertain" || receipt.creation === "acknowledged") {
      try {
        await dispose(call, receipt, nonce);
        receipt.removed = true;
      } catch (error) {
        receipt.cleanupFailure = failure(step, error);
      }
    }
  }
  // Unconfirmed cleanup takes precedence without discarding the original failure receipt.
  if (receipt.cleanupFailure) throw new EngineError("CLEANUP_UNCONFIRMED");
  if ("error" in outcome) throw outcome.error;
  return outcome;
}
