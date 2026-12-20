import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentExecutionEvent, AgentInput, AgentOutput, ExecutionError } from "../../types.js";
import { matchesParseIntFixture, parseIntObjective, type ParseIntFixtureOptions } from "../parse-int-policy.js";
import { isTaskInput } from "./omega.js";
import { PatchStore } from "./patch.js";
import { propose } from "./strategies.js";
import { checkPath, decodeSnapshot, RepairFailure, type RepairWorkspace } from "./workspace.js";

export type CodeRepairInput = AgentInput<"code-repair">;
export type CodeRepairOutput = AgentOutput<"code-repair">;
export interface CodeRepairOptions extends ParseIntFixtureOptions {
  readonly workspace: RepairWorkspace;
  readonly dryRun?: boolean;
  readonly timeoutMs?: number;
  readonly onEvent?: (event: AgentExecutionEvent) => void;
}

function failure(cause: unknown, remaining: boolean): ExecutionError {
  if (cause instanceof RepairFailure) {
    return { code: cause.code, message: cause.message, retryable: cause.transient && remaining };
  }
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return { code: "FILE_NOT_FOUND", message: "Authorised file not found.", retryable: false };
  if (["EBUSY", "EAGAIN", "EMFILE", "ENFILE", "EIO"].includes(code ?? "")) {
    return { code: "WORKSPACE_BUSY", message: "Snapshot is temporarily unavailable.", retryable: remaining };
  }
  return { code: "UNSAFE_WORKSPACE", message: "Cannot safely access the isolated snapshot.", retryable: false };
}

function authorised(input: CodeRepairInput, grant: CodeRepairInput): boolean {
  const { task } = input;
  return isDeepStrictEqual(input.run, grant.run) && task.taskId === grant.task.taskId &&
    task.objective === grant.task.objective && isDeepStrictEqual(task.issue, grant.task.issue) &&
    task.createdAt === grant.task.createdAt && task.maxRetries === grant.task.maxRetries;
}

// One instance per authorised task. The coordinator, not this agent, schedules
// subsequent attempts. Never let a late read own the continuation that publishes.
export function createCodeRepairAgent({ workspace, dryRun = false, timeoutMs = 5000, onEvent, offlineFixtureEvidence }: CodeRepairOptions) {
  const grant = structuredClone(workspace.authorised);
  const inScope = grant.task.objective !== parseIntObjective || matchesParseIntFixture(grant, offlineFixtureEvidence);
  const baseHash = workspace.baseHash;
  const patches = new PatchStore();
  // workflowRunId and taskId are pinned by the grant. retryCount is the
  // only component of the attempt key that can vary within this instance.
  const attempts = new Map<number, { input: CodeRepairInput; result?: CodeRepairOutput }>();
  let active: { count: number; job: Promise<CodeRepairOutput> } | undefined;

  async function repair(request: CodeRepairInput, signal?: AbortSignal): Promise<CodeRepairOutput> {
    const startedAt = new Date().toISOString();
    // The typed API can still be called by JS. Do not dereference malformed
    // payloads or return their arbitrary fields as attempt identifiers.
    if (!isTaskInput(request)) {
      return {
        taskId: grant.task.taskId, retryCount: grant.task.retryCount, startedAt, endedAt: new Date().toISOString(),
        outcome: { status: "failed", error: { code: "INVALID_INPUT", message: "Invalid repair task.", retryable: false } }
      };
    }
    const input = structuredClone(request);
    const { run, task } = input;
    const { taskId, retryCount } = task;
    const finish = (outcome: CodeRepairOutput["outcome"]): CodeRepairOutput => ({
      taskId, retryCount, startedAt, endedAt: new Date().toISOString(), outcome
    });
    const fail = (cause: unknown) => finish({ status: "failed", error: failure(cause, retryCount < task.maxRetries) });
    const previous = attempts.get(retryCount);
    try {
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 || !/^[a-f0-9]{64}$/.test(baseHash)) {
        throw new RepairFailure("UNSAFE_WORKSPACE", "A bounded timeout and trusted base hash are required.");
      }
      if (previous && run.workflowRunId === grant.run.workflowRunId && taskId === grant.task.taskId &&
          !isDeepStrictEqual(previous.input, input)) {
        throw new RepairFailure("ATTEMPT_CONFLICT", "Attempt identity already belongs to different input.");
      }
      checkPath(task.issue.filePath);
      const actionable = ["pending", "running", "retrying"];
      if (!inScope || !authorised(input, grant) || !actionable.includes(task.status) || !actionable.includes(grant.task.status) ||
          task.issue.severity === "high" || task.issue.severity === "critical") {
        throw new RepairFailure("UNAUTHORISED_TASK", "Task is outside the authorised low-risk scope.");
      }
      if (retryCount > task.maxRetries) throw new RepairFailure("RETRY_LIMIT", "Task retry budget exhausted.");
      if (signal?.aborted) throw new RepairFailure("CANCELLED", "Repair cancelled.");
      if (active) {
        if (active.count === retryCount) return structuredClone(await active.job);
        throw new RepairFailure("BUSY", "Another repair attempt is in progress.", true);
      }
      if (previous?.result?.outcome.status === "failed") return structuredClone(previous.result);
      const last = attempts.get(retryCount - 1)?.result?.outcome;
      if (retryCount !== grant.task.retryCount && (last?.status !== "failed" || !last.error.retryable)) {
        throw new RepairFailure("RETRY_NOT_ALLOWED", "Expected an authorised attempt or a retryable predecessor.");
      }
    } catch (cause) {
      const result = fail(cause);
      if (result.outcome.status === "failed" && isDeepStrictEqual(run, grant.run) && taskId === grant.task.taskId) {
        emit("failed", result.outcome.error.message, result.outcome.error);
      }
      return result;
    }

    function emit(status: AgentExecutionEvent["status"], message: string, error?: ExecutionError) {
      const event: AgentExecutionEvent = {
        workflowRunId: run.workflowRunId, traceId: run.traceId, eventId: randomUUID(),
        timestamp: new Date().toISOString(), step: { agent: "code-repair", taskId, retryCount },
        status, message, ...(error ? { error: { ...error } } : {})
      };
      try { onEvent?.(event); } catch { /* An observer cannot invalidate an issued patch. */ }
    }

    async function execute(): Promise<CodeRepairOutput> {
      const deadline = performance.now() + timeoutMs;
      const controller = new AbortController();
      const cancel = () => controller.abort(new RepairFailure("CANCELLED", "Repair cancelled."));
      const timeout = () => controller.abort(new RepairFailure("TIMEOUT", "Repair deadline exceeded.", true));
      const timer = setTimeout(timeout, timeoutMs);
      const check = () => {
        if (performance.now() >= deadline) timeout();
        controller.signal.throwIfAborted();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      try {
        emit("running", "Checking authorised repair snapshot.");
        check();
        const stopped = new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
        });
        const bytes = await Promise.race([workspace.read(controller.signal), stopped]);
        check();
        const before = decodeSnapshot(bytes, baseHash);
        check();
        if (previous?.result) return previous.result;
        const { after, summary } = propose(task, before);
        const change = patches.publish(input, before, after, summary, dryRun, check);
        return finish({ status: "succeeded", change });
      } catch (cause) {
        return fail(cause);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      }
    }

    attempts.set(retryCount, previous ?? { input });
    const job = Promise.resolve().then(execute);
    active = { count: retryCount, job };
    try {
      const result = await job;
      if (!previous?.result) attempts.set(retryCount, { input, result });
      const outcome = result.outcome;
      if (outcome.status === "failed") emit("failed", outcome.error.message, outcome.error);
      else emit("succeeded", dryRun ? "Dry-run preview ready." : "Repair candidate ready for review.");
      return structuredClone(result);
    } finally {
      active = undefined;
    }
  }
  return Object.assign(repair, { resolvePatch: patches.resolve });
}
