import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentExecutionEvent, ExecutionError, MaintenanceTask, TaskInput } from "../types.js";
import { createRepositoryScanner, type ScanEvidence } from "../agents/repository-scanner/index.js";
import { createTaskPlanner, type PlanningReport } from "../agents/task-planner/index.js";
import { createCodeRepairAgent } from "../agents/code-repair/index.js";
import { createQualityVerifier } from "../agents/quality-verifier/index.js";
import { ScanError } from "../integrations/sonarqube/findings.js";
import { parseIntObjective } from "../agents/parse-int-policy.js";
import { loadPatch, persistPatch } from "./artifacts.js";
import { authorizeRevision, scanBinding } from "./authorization.js";
import { privateText } from "./store.js";
import { generateReport } from "./reporting.js";
import { bounded, deadline } from "./limits.js";
import { agents, log, type Grant, type RunState, type Stage, type WorkflowOptions } from "./types.js";

export class StageError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function nextTask(state: RunState) {
  state.stage = state.cursor < state.checkpoint.tasks.length ? "repair" : "report";
}

function settle(state: RunState, status: MaintenanceTask["status"], error?: ExecutionError) {
  const task = state.checkpoint.tasks[state.cursor];
  state.checkpoint.tasks[state.cursor++] = { ...task, status, updatedAt: new Date().toISOString(), ...(error && { error }) };
  nextTask(state);
}

async function grantFor(options: WorkflowOptions, input: TaskInput, signal: AbortSignal): Promise<Grant> {
  const grant = await bounded(signal, async () => options.authorize?.(structuredClone(input), signal));
  if (!grant || !isDeepStrictEqual(grant.workspace.authorised, input) || !grant.tests.length ||
      !/^[a-f0-9]{64}$/.test(grant.workspace.baseHash)) {
    throw new StageError("AUTHORIZATION_REQUIRED", "A matching independent workspace grant and trusted tests are required.");
  }
  return grant;
}

type Observe = (event: AgentExecutionEvent) => void;

async function scan(state: RunState, options: WorkflowOptions, signal: AbortSignal, onEvent: Observe) {
  let evidence: ScanEvidence | undefined;
  const transport = options.mode === "offline" ? options.transport : { env: process.env, fetch };
  const scanner = createRepositoryScanner({
    branch: state.branch, onEvent, onEvidence(value) { evidence = value; },
    transport: { ...transport, fetch(url, init) {
      return transport.fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
    } }
  });
  const result = await bounded(signal, () => scanner(state.checkpoint.run));
  if (!evidence || !isDeepStrictEqual(result.run, state.checkpoint.run) || evidence.branch !== state.branch) {
    throw new StageError("MISSING_EVIDENCE", "The scanner supplied no matching evidence.");
  }
  // Reject a sensitive response before it reaches either persistence or the planner.
  if (privateText(JSON.stringify(evidence))) {
    throw new StageError("SENSITIVE_FINDING", "A scanner field cannot be safely retained.");
  }
  state.evidence = evidence;
  state.checkpoint.issues = [...result.issues];
  state.stage = "plan";
}

async function plan(state: RunState, options: WorkflowOptions, signal: AbortSignal, onEvent: Observe) {
  const { run, issues } = state.checkpoint;
  const evidence = state.evidence;
  if (!evidence) throw new StageError("MISSING_EVIDENCE", "Cannot plan without scanner evidence.");
  let report: PlanningReport | undefined;
  const planner = createTaskPlanner({ evidence, provider: options.plannerProvider, onEvent,
    onReport(value) { report = value; } });
  const tasks = await bounded(signal, () => planner({ run, issues }));
  if (!report || !isDeepStrictEqual(report.run, run) || new Set(tasks.map(t => t.taskId)).size !== tasks.length ||
      new Set(tasks.map(t => t.issue.filePath.toLowerCase())).size !== tasks.length) {
    throw new StageError("INVALID_PLAN", "The planner returned inconsistent or duplicate tasks.");
  }
  state.exclusions = report.decisions.filter(item => item.code !== "PLANNED");
  if (evidence.verification === "unverified") {
    // Reporting only. Do not put withheld findings back into a planner input.
    state.checkpoint.issues = evidence.findings.map(item => item.issue);
    state.status = "partial";
  } else {
    state.checkpoint.tasks = [...tasks];
    if (options.revisionHost) {
      state.scanBindings = {};
      for (const task of tasks) {
        const digest = scanBinding({ run, task }, evidence);
        if (digest) state.scanBindings[task.taskId] = digest;
      }
    }
  }
  delete state.evidence;
  nextTask(state);
}

async function attempt(state: RunState, options: WorkflowOptions, dir: string, signal: AbortSignal, onEvent: Observe) {
  const cp = state.checkpoint;
  const task = cp.tasks[state.cursor];
  const input = { run: cp.run, task };
  const previous = cp.repairs.at(-1);
  const ref = state.artifacts.at(-1);
  const candidate = state.stage === "verify" && previous?.outcome.status === "succeeded" ? previous.outcome.change : undefined;
  if (state.stage === "verify" && (!candidate || !ref || previous?.taskId !== task.taskId || previous.retryCount !== task.retryCount)) {
    throw new StageError("INVALID_ARTIFACT", "No matching candidate for this attempt.");
  }

  const revision = options.revisionHost && await authorizeRevision(options.revisionHost, input, state.branch,
    state.scanBindings?.[task.taskId], candidate, signal);
  // No fallback to a generic workspace, the CLI demo or an evidence field on a legacy grant.
  if (!revision && (options.revisionHost || state.scanBindings || task.objective === parseIntObjective)) {
    throw new StageError("AUTHORIZATION_REQUIRED", "A fresh reviewed revision grant is required.");
  }
  const { workspace, tests, requireSonar = false } = revision ?? await grantFor(options, input, signal);
  const offlineFixtureEvidence = revision?.offlineFixtureEvidence;
  const checkLease = () => {
    if (revision && !revision.current()) throw new StageError("AUTHORIZATION_REQUIRED", "The revision grant expired.");
  };
  const timeoutMs = options.stageTimeoutMs ?? 60_000;
  if (state.stage === "repair") {
    const repair = createCodeRepairAgent({ workspace, offlineFixtureEvidence, onEvent, timeoutMs });
    const result = await repair(input, signal);
    checkLease();
    if (result.outcome.status === "failed") {
      cp.repairs.push(result);
      const { error } = result.outcome;
      if (error.retryable && task.retryCount < task.maxRetries && !signal.aborted) {
        const retryCount = task.retryCount + 1;
        cp.tasks[state.cursor] = { ...task, retryCount, status: "retrying", updatedAt: result.endedAt };
        onEvent({ eventId: randomUUID(), workflowRunId: cp.run.workflowRunId, traceId: cp.run.traceId,
          timestamp: result.endedAt, status: "retrying", message: "Retry scheduled within the existing task budget.",
          step: { agent: "code-repair", taskId: task.taskId, retryCount } });
      } else settle(state, "failed", error);
      return;
    }
    const { change } = result.outcome;
    const patch = repair.resolvePatch(change.patchRef);
    const artifact = await persistPatch(dir, input, workspace.baseHash, change, patch, requireSonar);
    state.artifacts.push(revision ? { ...artifact, bindingHash: revision.bindingHash } : artifact);
    cp.repairs.push(result);
    state.stage = "verify";
    return;
  }

  if (!candidate || !ref || ref.baseHash !== workspace.baseHash || ref.bindingHash !== revision?.bindingHash ||
      (revision && requireSonar !== ref.requireSonar)) {
    throw new StageError("INVALID_ARTIFACT", "Candidate baseline or verification policy does not match this attempt.");
  }
  const patch = await loadPatch(dir, input, candidate, ref);
  checkLease();
  const verify = createQualityVerifier({ workspace, tests, candidate, offlineFixtureEvidence, onEvent, timeoutMs,
    requireSonar: requireSonar || ref.requireSonar,
    resolvePatch: key => key === ref.patchRef ? patch : undefined });
  const verification = await verify({ ...input, change: candidate }, signal);
  checkLease();
  cp.verifications.push(verification);
  for (const check of verification.checks) {
    const durationMs = JSON.parse(check.details ?? "{}").durationMs;
    log(state, "check", { taskId: task.taskId, retryCount: task.retryCount, check: check.name,
      status: check.status, durationMs });
  }
  // A verification failure is not authority for a new repair, even when a check is transient.
  if (verification.outcome.status === "failed") settle(state, "failed", verification.outcome.error);
  else settle(state, "succeeded");
}

function failure(cause: unknown, signal: AbortSignal, cancelled: boolean): ExecutionError {
  if (cancelled) return { code: "CANCELLED", message: "Workflow cancelled by its caller.", retryable: false };
  if (signal.aborted) return { code: "TIMEOUT", message: "Stage deadline exceeded.", retryable: false };
  if (cause instanceof ScanError) return cause.toJSON();
  if (cause instanceof StageError) return { code: cause.code, message: cause.message, retryable: false };
  return { code: "STAGE_FAILED", message: "Workflow stage failed safely.", retryable: false };
}

export async function executeStage(state: RunState, options: WorkflowOptions, dir: string, stage: Stage) {
  const cp = state.checkpoint;
  const task = stage === "repair" || stage === "verify" ? cp.tasks[state.cursor] : undefined;
  const step = task ? { agent: agents[stage as "repair" | "verify"], taskId: task.taskId, retryCount: task.retryCount }
    : { agent: agents[stage as "scan" | "plan" | "report"] };
  const { signal, close } = deadline(options.stageTimeoutMs ?? 60_000, stage === "report" ? undefined : options.signal);
  const start = performance.now();
  let active = true;
  const observe = (event: AgentExecutionEvent) => {
    if (!active) return;
    cp.events.push(event);
    log(state, "agent", { stage, status: event.status, code: event.error?.code,
      ...("taskId" in event.step && { taskId: event.step.taskId, retryCount: event.step.retryCount }) });
  };
  try {
    signal.throwIfAborted();
    if (stage === "scan") await scan(state, options, signal, observe);
    else if (stage === "plan") await plan(state, options, signal, observe);
    else if (stage === "report") await generateReport(state, observe, signal);
    else await attempt(state, options, dir, signal, observe);
  } catch (cause) {
    const error = failure(cause, signal, options.signal?.aborted === true);
    const last = cp.events.at(-1);
    if (last?.step.agent !== step.agent || last.error?.code !== error.code || !isDeepStrictEqual(last.step, step)) {
      observe({ eventId: randomUUID(), workflowRunId: cp.run.workflowRunId, traceId: cp.run.traceId,
        timestamp: new Date().toISOString(), step, status: "failed", message: error.message, error });
    }
    if (stage === "report") throw new Error("Morning report generation failed.");
    if (task) settle(state, error.code === "AUTHORIZATION_REQUIRED" ? "waiting" : "failed", error);
    else {
      state.status = "failed";
      state.stage = "report";
    }
  } finally {
    close();
    active = false;
    if (options.signal?.aborted && stage !== "report") {
      state.status = "cancelled";
      state.stage = "report";
    }
    log(state, "stage.completed", { stage, durationMs: Math.round(performance.now() - start),
      ...(task && { taskId: task.taskId, retryCount: task.retryCount }) });
  }
}
