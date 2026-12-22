import childProcess from "node:child_process";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { sha256 } from "../../code-repair/workspace.js";
import type { ProcessObservation, RunnerEvidence } from "./backend-evidence.js";
import { evidenceLimits } from "./backend-execution.js";
import { backendTests } from "./backend-inventory.js";
import type { Problem } from "./evidence.js";

const scenarios = ["pass", "compiler-error", "fail", "hook", "file-hook", "skip", "todo", "cancel-test", "missing-entry",
  "hang", "exit", "missing", "oversize", "noisy", "malformed", "partial", "duplicate", "wrong-identity", "contradiction", "runner-error"] as const;
export type FixtureScenario = typeof scenarios[number];
type Operation = "compilation" | "regression";
type Report = { exitCode: number; data: unknown[] };
type Result = { observation: ProcessObservation } & ({ problem: Problem } | { report: Report });
const directory = fileURLToPath(new URL("./tests/", import.meta.url));
const worker = fileURLToPath(new URL("./tests/runner-child.ts", import.meta.url));

function decode(bytes: Buffer, expected: string): { problem: Problem } | { report: Report } {
  if (!bytes.length || bytes.at(-1) !== 10) return { problem: "INCOMPLETE" };
  try {
    const text = bytes.toString("latin1", 0, bytes.length - 1);
    if (/[^\x20-\x7e]|\\/.test(text)) throw new Error();
    let depth = 0;
    for (const c of text) {
      if (c === "[" || c === "{") {
        if (++depth > 5) throw new Error();
      } else if (c === "]" || c === "}") depth--;
    }
    const { binding, exitCode, data, complete } = JSON.parse(text);
    if (complete !== true || !Array.isArray(data) || !Number.isInteger(exitCode) ||
        JSON.stringify({ binding, exitCode, data, complete }) !== text) throw new Error();
    if (binding !== expected) return { problem: "IDENTITY_MISMATCH" };
    return { report: { exitCode, data } };
  } catch {
    return { problem: "INVALID_RESULTS" };
  }
}

/** Only the fixed, childless synthetic worker is executable. Never use manifest argv as launch parameters. */
export async function superviseFixture(operation: Operation, scenario: FixtureScenario, identity: RunnerEvidence["identity"],
                                       origin: number, timeoutMs: number, signal: AbortSignal): Promise<Result> {
  const elapsed = () => Math.floor(performance.now() - origin);
  const observation: ProcessObservation = { startedAtMs: elapsed(), endedAtMs: elapsed(), termination: "lost",
    exitCode: null, signal: null, timedOut: false, cancelled: false };
  if (!scenarios.includes(scenario) || (operation !== "compilation" && operation !== "regression") ||
      !Number.isFinite(origin) || observation.startedAtMs < 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    return { observation, problem: "INVALID_RESULTS" };
  }
  if (signal.aborted || observation.startedAtMs >= timeoutMs) {
    observation.cancelled = signal.aborted;
    observation.timedOut = !signal.aborted;
    return { observation, problem: signal.aborted ? "CANCELLED" : "TIMEOUT" };
  }
  const binding = sha256(JSON.stringify(["backend-fixture/v1", operation, identity]));
  const limit = operation === "compilation" ? evidenceLimits.runnerBytes : evidenceLimits.frameworkBytes;
  const chunks: Buffer[] = [];
  let size = 0;
  let noise = 0;
  let launched = false;
  let exited = false;
  let problem: Problem | undefined;
  try {
    const child = childProcess.spawn(process.execPath, [worker, operation], {
      cwd: directory, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "pipe"],
      env: { FIXTURE_BINDING: binding, FIXTURE_SCENARIO: scenario, FIXTURE_ENTRIES: JSON.stringify(backendTests) }
    });
    const channel = child.stdio[3] as Readable;
    const pipes = [child.stdout!, child.stderr!, channel];
    let release!: () => void;
    const closed = new Promise<void>(resolve => { release = resolve; });
    let grace: NodeJS.Timeout | undefined;
    const stop = (reason: Problem) => {
      problem ??= reason;
      if (grace) return;
      // Do not report cleanup as confirmed if the OS never acknowledges termination.
      grace = setTimeout(() => {
        problem = "INFRASTRUCTURE_FAILURE";
        child.unref();
        release();
      }, 2000);
      if (!exited && child.pid) {
        try { child.kill("SIGKILL"); } catch { problem = "INFRASTRUCTURE_FAILURE"; }
      }
    };
    const cancel = () => { observation.cancelled = true; stop("CANCELLED"); };
    const expire = () => { observation.timedOut = true; stop("TIMEOUT"); };
    child.once("close", release);
    child.once("spawn", () => { launched = !!child.pid; });
    child.on("error", () => { problem ??= "INFRASTRUCTURE_FAILURE"; });
    child.once("exit", (code, terminationSignal) => {
      exited = true;
      observation.exitCode = code;
      observation.signal = terminationSignal;
      observation.termination = terminationSignal ? "signal" : code === null ? "lost" : "exit";
    });
    for (const pipe of pipes) pipe.on("error", () => stop("INCOMPLETE"));
    for (const pipe of [child.stdout!, child.stderr!]) pipe.on("data", (chunk: Buffer) => {
      noise += chunk.length;
      if (noise > 64 * 1024) stop("INVALID_RESULTS");
    });
    channel.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) stop("INVALID_RESULTS");
      else if (!problem) chunks.push(chunk);
    });
    signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(expire, Math.max(1, timeoutMs - elapsed()));
    try {
      if (signal.aborted) cancel();
      await closed;
      observation.endedAtMs = elapsed();
      if (signal.aborted) cancel();
      else if (observation.endedAtMs >= timeoutMs) expire();
      if (problem) return { observation, problem };
      if (!launched || !exited || observation.termination !== "exit" || ![0, 1, 2].includes(observation.exitCode!)) {
        return { observation, problem: "INFRASTRUCTURE_FAILURE" };
      }
      if (pipes.some(pipe => !pipe.readableEnded)) return { observation, problem: "INCOMPLETE" };
      const decoded = decode(Buffer.concat(chunks, size), binding);
      if ("report" in decoded && decoded.report.exitCode !== observation.exitCode) return { observation, problem: "INVALID_RESULTS" };
      return { observation, ...decoded };
    } finally {
      clearTimeout(timer);
      clearTimeout(grace);
      signal.removeEventListener("abort", cancel);
      for (const pipe of pipes) pipe.destroy();
    }
  } catch {
    observation.endedAtMs = elapsed();
    return { observation, problem: "INFRASTRUCTURE_FAILURE" };
  }
}
