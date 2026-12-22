import { types } from "node:util";
import { evidenceLimits, prepareBackendExecution, type BackendExecution, type ReviewedNode } from "./backend-execution.js";
import type { Decision, Problem } from "./evidence.js";
import { isDigest, uniqueDigests } from "./policy.js";

type Identity = BackendExecution["baseline"] & { readonly runId: string };
type Measurement = Pick<Identity, "sourceDigest" | "treeDigest">;
type Check = { started: boolean; completed: boolean; exitCode: number };
export type CompilationEvidence = Check & { compilerInputs: string; diagnostics: string[] };

export interface RunnerEvidence {
  kind: "offline-runner/v1";
  identity: Identity;
  before: Measurement;
  after: Measurement;
  compilation: CompilationEvidence;
  regression: Check & { manifestDigest: string };
  complete: boolean;
  truncated: boolean;
}

/** Monotonic offsets from a common run origin; not the child process's own exit report. */
export interface ProcessObservation {
  startedAtMs: number;
  endedAtMs: number;
  termination: "exit" | "signal" | "lost";
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
}
export interface SupervisorEvidence {
  kind: "offline-supervisor/v1";
  identity: Identity;
  compilation: ProcessObservation;
  regression: ProcessObservation;
}

type Status = "passed" | "failed" | "skipped" | "cancelled" | "todo" | "incomplete";
export type NodeEvent = ({ type: "start" } & ReviewedNode) | { type: "end"; id: string; status: Status };
type Counts = Record<Status | "total" | "containers" | "failedContainers", number>;
export interface FrameworkEvidence {
  kind: "offline-framework/v1";
  identity: Identity;
  files: { path: string; digest: string; started: boolean; completed: boolean; status: Status; events: NodeEvent[] }[];
  summary: Counts;
  complete: boolean;
  truncated: boolean;
}

/** Separate bounded synthetic channels. No stdout, stderr, result object or workflow decision input. */
export interface OfflineFrames { runner: string; supervisor: string; framework: string }

class InvalidEvidence extends Error {
  constructor(readonly problem: Problem) { super("Invalid offline backend evidence."); }
}

function reject(problem: Problem = "INVALID_RESULTS"): never {
  throw new InvalidEvidence(problem);
}

// The wire vocabulary uses only literal ASCII keys, paths, enums and digests. Bound structural work
// before parsing; round-trip to reject duplicate keys, lossy numbers and noncanonical encoding.
function decode<T>(text: string, limit: number): T {
  if (typeof text !== "string" || text.length > limit || /[^\x20-\x7e]|\\/.test(text)) reject();
  let depth = 0;
  let separators = 0;
  let quoted = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === "[" || char === "{") {
      if (++depth > 6) reject();
    } else if (char === "]" || char === "}") depth--;
    else if (char === "," && ++separators > evidenceLimits.nodes * 10) reject();
  }
  const value = JSON.parse(text);
  if (JSON.stringify(value) !== text) reject();
  return value;
}

function exact(value: object, ...keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length ||
      !keys.every(key => Object.hasOwn(value, key))) reject();
}

// Flat records only. Never recursively compare a submitted object or trust its extra fields.
function match<T extends object>(actual: T, expected: T, problem: Problem = "IDENTITY_MISMATCH") {
  const keys = Object.keys(expected) as (keyof T & string)[];
  exact(actual, ...keys);
  if (keys.some(key => actual[key] !== expected[key])) reject(problem);
}

function complete(record: { complete: boolean; truncated: boolean }) {
  if (record.complete !== true || record.truncated !== false) reject("INCOMPLETE");
}

function processEnd(observed: ProcessObservation, check: Check, after: number, budget: number) {
  exact(observed, "startedAtMs", "endedAtMs", "termination", "exitCode", "signal", "timedOut", "cancelled");
  if (!Number.isSafeInteger(observed.startedAtMs) || !Number.isSafeInteger(observed.endedAtMs) ||
      typeof observed.cancelled !== "boolean" || typeof observed.timedOut !== "boolean") reject();
  if (observed.cancelled) reject("CANCELLED");
  if (observed.timedOut || observed.endedAtMs > budget) reject("TIMEOUT");
  if (check.started !== true || check.completed !== true || observed.termination !== "exit" || observed.signal !== null ||
      observed.startedAtMs < after || observed.endedAtMs < observed.startedAtMs || observed.exitCode !== check.exitCode) reject();
  return observed.endedAtMs;
}

function validateRunner(identity: Identity, frames: OfflineFrames, after: number, budget: number) {
  const runner = decode<RunnerEvidence>(frames.runner, evidenceLimits.runnerBytes);
  const supervisor = decode<SupervisorEvidence>(frames.supervisor, evidenceLimits.supervisorBytes);
  exact(runner, "kind", "identity", "before", "after", "compilation", "regression", "complete", "truncated");
  exact(supervisor, "kind", "identity", "compilation", "regression");
  if (runner.kind !== "offline-runner/v1" || supervisor.kind !== "offline-supervisor/v1") reject();
  match(runner.identity, identity);
  match(supervisor.identity, identity);
  complete(runner);
  const expected = { sourceDigest: identity.sourceDigest, treeDigest: identity.treeDigest };
  match(runner.before, expected);
  match(runner.after, expected);
  const { compilation, regression } = runner;
  exact(compilation, "started", "completed", "exitCode", "compilerInputs", "diagnostics");
  exact(regression, "started", "completed", "exitCode", "manifestDigest");
  if (compilation.compilerInputs !== identity.compilerInputs || regression.manifestDigest !== identity.manifestDigest) reject("IDENTITY_MISMATCH");
  const { diagnostics, exitCode } = compilation;
  if (!Array.isArray(diagnostics) || diagnostics.length > evidenceLimits.diagnostics || !uniqueDigests(diagnostics) ||
      !(diagnostics.length ? [1, 2] : [0]).includes(exitCode)) reject();
  const compiled = processEnd(supervisor.compilation, compilation, after, budget);
  const end = processEnd(supervisor.regression, regression, compiled, budget);
  return { diagnostics, compilation: Object.freeze({ exitCode, diagnosticCount: diagnostics.length }),
    exitCode: regression.exitCode, end };
}

type Manifest = BackendExecution["manifest"];
type FileReport = FrameworkEvidence["files"][number];

// Node may interleave siblings. An edge is legal only while its reviewed parent is open;
// every child must close before the parent. No recursion or dependency on display names.
function validateFile(file: FileReport, entry: Manifest["files"][number], counts: Counts, failures: Set<string>) {
  if (file.started !== true || file.completed !== true || file.digest !== entry.digest ||
      !Array.isArray(file.events) || file.events.length !== entry.nodes.length * 2) reject("INCOMPLETE");
  const pending = new Map(entry.nodes.map(node => [node.id, node]));
  const open: typeof pending = new Map();
  const children = new Map<string, number>();
  const failedChild = new Set<string>();
  const before = failures.size;
  for (const event of file.events) {
    if (event.type === "start") {
      exact(event, "type", "id", "parent", "kind");
      const node = pending.get(event.id);
      if (!node || event.parent !== node.parent || event.kind !== node.kind ||
          (node.parent !== null && !open.has(node.parent))) reject();
      pending.delete(node.id);
      open.set(node.id, node);
      if (node.parent) children.set(node.parent, (children.get(node.parent) ?? 0) + 1);
      continue;
    }
    exact(event, "type", "id", "status");
    const node = open.get(event.id);
    if (event.type !== "end" || !node || children.get(event.id)) reject();
    open.delete(node.id);
    if (node.parent) children.set(node.parent, children.get(node.parent)! - 1);
    if (event.status === "skipped" || event.status === "todo") reject("SKIPPED_TESTS");
    if (event.status === "cancelled" || event.status === "incomplete") reject("INCOMPLETE");
    if (event.status === "failed") {
      failures.add(node.id);
      if (node.parent) failedChild.add(node.parent);
    } else if (event.status !== "passed" || failedChild.has(node.id)) reject();
    if (node.container) {
      counts.containers++;
      if (event.status === "failed") counts.failedContainers++;
    } else {
      counts.total++;
      counts[event.status]++;
    }
  }
  if (pending.size || open.size) reject("INCOMPLETE");
  if (file.status === "failed") failures.add(file.path); // e.g. a file-level hook failed
  else if (file.status !== "passed" || failures.size !== before) reject();
}

function validateFramework(identity: Identity, manifest: Manifest, text: string, exitCode: number) {
  const report = decode<FrameworkEvidence>(text, evidenceLimits.frameworkBytes);
  exact(report, "kind", "identity", "files", "summary", "complete", "truncated");
  if (report.kind !== "offline-framework/v1") reject();
  match(report.identity, identity);
  complete(report);
  if (!Array.isArray(report.files) || report.files.length !== manifest.files.length) reject("TEST_COUNT_CHANGED");
  const remaining = new Map(manifest.files.map(file => [file.path, file]));
  const counts: Counts = { total: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0, todo: 0, incomplete: 0,
    containers: 0, failedContainers: 0 };
  const failures = new Set<string>();
  for (const file of report.files) {
    exact(file, "path", "digest", "started", "completed", "status", "events");
    const entry = remaining.get(file.path);
    if (!entry) reject("TEST_INVENTORY_CHANGED");
    remaining.delete(file.path);
    validateFile(file, entry, counts, failures);
  }
  if (remaining.size || !counts.total || exitCode !== (failures.size ? 1 : 0)) reject();
  match(report.summary, counts, "INVALID_RESULTS");
  const failedFiles = report.files.filter(file => file.status === "failed").length;
  return { regression: Object.freeze({ exitCode, failedFiles, counts: Object.freeze(counts) }), failures };
}

function validatePhase(identity: Identity, manifest: Manifest, frames: OfflineFrames, after: number) {
  if (!frames || types.isProxy(frames) || Object.getPrototypeOf(frames) !== Object.prototype ||
      Reflect.ownKeys(frames).length !== 3) reject();
  for (const key of ["runner", "supervisor", "framework"]) {
    const descriptor = Object.getOwnPropertyDescriptor(frames, key);
    if (!descriptor?.enumerable || typeof descriptor.value !== "string") reject();
  }
  const { diagnostics, compilation, exitCode, end } = validateRunner(identity, frames, after, manifest.timeoutMs);
  const { regression, failures } = validateFramework(identity, manifest, frames.framework, exitCode);
  for (const digest of diagnostics) failures.add(`compiler:${digest}`);
  return { end, failures, summary: Object.freeze({ identity, compilation, regression }) };
}

function cleanPair(before: Set<string>, after: Set<string>): Decision {
  for (const failure of after) {
    if (!before.has(failure)) return { outcome: "rejected", reason: "REGRESSION" };
  }
  if (after.size) return { outcome: "rejected", reason: "BASELINE_FAILURE" };
  if (before.size) return { outcome: "rejected", reason: "BASELINE_IMPROVED" };
  return { outcome: "would-pass" };
}

/** The host supplies fresh challenges independently of all three frames. One consumption even on failure.
 * This bounded rehearsal scope neither authenticates observations nor extends the original grant. */
export async function prepareBackendEvidence(...args: Parameters<typeof prepareBackendExecution>) {
  const { manifest, baseline, candidate } = await prepareBackendExecution(...args);
  const challenges = new Set<string>();
  function openRun(runId: string) {
    if (!isDigest(runId) || challenges.has(runId) || challenges.size >= 128) reject("IDENTITY_MISMATCH");
    challenges.add(runId);
    const before = Object.freeze({ ...baseline, runId });
    const after = Object.freeze({ ...candidate, runId });
    const result = { kind: "offline-backend-comparison/v1", runId, manifestDigest: manifest.manifestDigest,
      verified: false, executionAuthorized: false, repairAuthorized: false } as const;
    let consumed = false;
    function compare(baselineFrames: OfflineFrames, candidateFrames: OfflineFrames) {
      if (consumed) reject("IDENTITY_MISMATCH");
      consumed = true;
      try {
        const first = validatePhase(before, manifest, baselineFrames, 0);
        const second = validatePhase(after, manifest, candidateFrames, first.end);
        return Object.freeze({ ...result, baseline: first.summary, candidate: second.summary,
          ...cleanPair(first.failures, second.failures) });
      } catch (error) {
        const reason = error instanceof InvalidEvidence ? error.problem : "INVALID_RESULTS";
        return Object.freeze({ ...result, outcome: "incomplete" as const, reason });
      }
    }
    return Object.freeze({ baseline: before, candidate: after, compare });
  }
  return Object.freeze({ manifest, openRun });
}
