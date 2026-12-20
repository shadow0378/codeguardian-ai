import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as backoff } from "node:timers/promises";
import { sha256 } from "../agents/code-repair/index.js";
import { readCheckpoint } from "../agents/morning-report/checkpoint.js";
import { agents, type RunState } from "./types.js";

export function privateText(text: string) {
  const credentials = [process.env.SONAR_TOKEN, process.env.OMEGA_MODEL_API_KEY, process.env.SMTP_PASSWORD];
  return /-----BEGIN |(?:password|secret|token|api[_-]?key|authorization)\s*[:=]|\bBearer\s|:\/\/[^\s/]+@|\b(?:gh[pousr]_|github_pat_|squ_|sqp_|sqa_|sk-)[\w-]+/i.test(text)
    || credentials.some(secret => secret && secret.length >= 8 && text.includes(secret));
}

/** Same-directory atomic replacement. A crash can leave a temp file, never a partially published record. */
export async function atomic(path: string, text: string) {
  if (privateText(text)) throw new Error("Refusing sensitive workflow data.");
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text, { flag: "wx", mode: 0o600, flush: true });
    // Windows sync/indexing processes can briefly hold a non-shareable handle. Never unlink
    // the last good checkpoint to work around this; retry only the atomic replacement.
    for (let retry = 0; ; retry++) {
      try {
        await rename(tmp, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (retry >= 5 || !["EBUSY", "EACCES", "EPERM"].includes(code ?? "")) throw error;
        await backoff(20 * 2 ** retry);
      }
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function readPrivate(path: string, maxBytes?: number) {
  const file = await lstat(path);
  if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1) throw new Error("Unsafe runtime file.");
  if (maxBytes === undefined) return readFile(path, "utf8");
  if (file.size > maxBytes) throw new Error("Oversized runtime file.");
  // A lossy UTF-8 replacement must never turn different patch bytes into the same digest preimage.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(path));
}

export function isRunId(id: string): boolean {
  return typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(id) && !/^(con|nul|prn|aux|com\d|lpt\d)$/.test(id);
}

async function directory(root: string | undefined, id: string, create: boolean) {
  if (!isRunId(id)) throw new Error("Invalid workflow run ID.");
  const parent = resolve(root ?? "runs");
  const dir = join(parent, id);
  if (create) await mkdir(parent, { recursive: true, mode: 0o700 });
  if (!(await lstat(parent)).isDirectory()) throw new Error("Unsafe runs root.");
  if (create) await mkdir(dir, { mode: 0o700 }); // exclusive: never overwrite a previous run
  if (!(await lstat(dir)).isDirectory()) throw new Error("Unsafe run directory.");
  return dir;
}

export async function withRun<T>(root: string | undefined, id: string, create: boolean, fn: (dir: string) => Promise<T>) {
  const dir = await directory(root, id, create);
  // A kernel-backed SQLite writer lock survives concurrent CLIs but is automatically released on process death.
  const lock = new DatabaseSync(join(dir, "writer.sqlite"));
  try {
    try { lock.exec("BEGIN IMMEDIATE"); } catch { throw new Error("Workflow run already active or locked."); }
    return await fn(dir);
  } finally {
    lock.close();
  }
}

export function statusOf(state: RunState) {
  return {
    run: state.checkpoint.run, branch: state.branch, mode: state.mode, stage: state.stage,
    status: state.status, delivery: state.delivery, endedAt: state.endedAt,
    findings: state.checkpoint.issues.length, tasks: state.checkpoint.tasks.length,
    verified: state.channels?.dashboard.metrics.verified ?? 0,
    attempts: state.checkpoint.repairs.length, checks: state.checkpoint.verifications.length,
    excluded: state.exclusions.length, nextStep: state.checkpoint.nextStep
  };
}

export async function save(dir: string, state: RunState) {
  const digest = sha256(JSON.stringify(state));
  await atomic(join(dir, "checkpoint.json"), JSON.stringify({ digest, state }));
  await writeViews(dir, state);
}

// Derived views can always be rebuilt from the checkpoint, including a crash between replacements.
export async function writeViews(dir: string, state: RunState) {
  await atomic(join(dir, "events.jsonl"), state.logs.map(entry => JSON.stringify({
    workflowRunId: state.checkpoint.run.workflowRunId, traceId: state.checkpoint.run.traceId, ...entry
  })).join("\n") + "\n");
  if (state.channels) {
    await atomic(join(dir, "dashboard.json"), JSON.stringify({ ...state.channels.dashboard,
      branch: state.branch, status: state.status, delivery: state.delivery, exclusions: state.exclusions }));
  }
  if (state.endedAt) {
    // Explicit allowlist: no project identifiers, paths, findings, patches, or human-readable diagnostics.
    const { mode, status, findings, tasks, attempts, checks, verified, excluded } = statusOf(state);
    await atomic(join(dir, "evidence.json"), JSON.stringify({ mode, status, findings, tasks, attempts, checks,
      verified, excluded, startedAt: state.checkpoint.run.startedAt, endedAt: state.endedAt,
      timeline: state.logs.map(({ at, kind, stage, durationMs, status }) => ({ at, kind, stage, durationMs, status })) }));
  }
}

const invalidCheckpoint = "Missing, incompatible or corrupt workflow checkpoint. No work was restarted.";

export async function load(dir: string, id: string): Promise<RunState> {
  let raw: string;
  try {
    raw = await readPrivate(join(dir, "checkpoint.json"));
  } catch {
    throw new Error(invalidCheckpoint);
  }
  return parseStoredRun(raw, id).state;
}

/** Validate a single publication, independent of the caller's filesystem access policy. */
export function parseStoredRun(raw: string, id: string) {
  try {
    const { state, digest }: { state: RunState; digest: string } = JSON.parse(raw);
    if (digest !== sha256(JSON.stringify(state)) || state.version !== 1 || privateText(raw)) throw new Error();
    const { checkpoint: cp, omega, cursor, stage, receipt } = state;
    const records = readCheckpoint(cp);
    if (cp.run.workflowRunId !== id || !/^[a-f0-9]{32}$/.test(cp.run.traceId) ||
        !["live", "offline"].includes(state.mode) || !Number.isInteger(cursor) || cursor < 0 || cursor > cp.tasks.length ||
        (stage === "done") !== !!state.channels || !["running", "succeeded", "partial", "failed", "cancelled"].includes(state.status) ||
        (state.endedAt && stage !== "done") || (stage === "plan" && !state.evidence) ||
        !Array.isArray(state.logs) || !Array.isArray(state.artifacts) || !Array.isArray(state.exclusions)) throw new Error();
    if (!Object.hasOwn(agents, stage) && stage !== "done") throw new Error();
    if (stage === "done" ? cp.nextStep !== null : cp.nextStep?.agent !== agents[stage]) throw new Error();
    if (cp.nextStep && "taskId" in cp.nextStep && cp.tasks[cursor]?.taskId !== cp.nextStep.taskId) throw new Error();
    if (receipt && (!Object.hasOwn(agents, receipt.stage) || typeof receipt.done !== "boolean")) throw new Error();
    const next = receipt?.stage ?? stage;
    if (omega) {
      const input = omega.state.input as { workflowRunId: string };
      if (input.workflowRunId !== id || !["after_superstep", "finished"].includes(omega.phase) ||
          (next !== "done" && !omega.nextNodeIds.length) || omega.nextNodeIds.some(node => !Object.hasOwn(agents, node))) {
        throw new Error();
      }
    } else if (next !== "scan") throw new Error();
    return { state, records };
  } catch {
    throw new Error(invalidCheckpoint);
  }
}

export async function inspectWorkflow(id: string, root?: string) {
  return statusOf(await load(await directory(root, id, false), id));
}
