import type { AgentExecutionEvent } from "../types.js";
import { createMorningReportGenerator } from "../agents/morning-report/index.js";
import { save } from "./store.js";
import { dispatchDigest } from "./email.js";
import { bounded, deadline } from "./limits.js";
import { log, type RunState, type WorkflowOptions } from "./types.js";

export async function generateReport(state: RunState, onEvent: (event: AgentExecutionEvent) => void, signal: AbortSignal) {
  const cp = state.checkpoint;
  const failed = cp.tasks.filter(task => task.status === "failed").length;
  if (state.status === "running") {
    if (failed && failed === cp.tasks.length) state.status = "failed";
    else if (state.exclusions.length || cp.tasks.some(task => task.status !== "succeeded")) state.status = "partial";
    else state.status = "succeeded";
  }
  cp.phase = state.status === "succeeded" ? "finished" : state.status === "failed" ? "failed" : "waiting";
  cp.nextStep = null;
  cp.createdAt = new Date().toISOString();
  const generate = createMorningReportGenerator({ onEvent, onReport(channels) { state.channels = channels; } });
  const report = await generate(cp, signal);
  // Agent 5 independently reconciles check outcomes, attempt, issue and patch identity.
  if (state.status === "succeeded" && report.verified.length !== cp.tasks.length) state.status = "partial";
  state.stage = "done";
}

/** Delivery is outside the Omega graph: an ambiguous send must never be replayed on resume. */
export async function deliver(dir: string, state: RunState, options: WorkflowOptions) {
  if (state.delivery === "sending") {
    state.delivery = "uncertain";
    log(state, "email.uncertain");
    return;
  }
  if (state.delivery !== "pending") return;
  const { channels, checkpoint, branch } = state;
  const { deliverEmail, email } = options;
  if (!channels || (!email && !deliverEmail) || options.signal?.aborted) {
    state.delivery = "disabled";
    log(state, "email.skipped");
    return;
  }
  const { run } = checkpoint;
  const deliveryId = `${run.workflowRunId}:morning`;
  state.delivery = "sending";
  log(state, "email.started");
  await save(dir, state);
  const { signal, close } = deadline(options.stageTimeoutMs ?? 60_000, options.signal);
  try {
    if (email) {
      const input = structuredClone({ channels, checkpoint, branch });
      state.delivery = await bounded(signal, () => dispatchDigest(email, input, deliveryId, signal));
    } else if (deliverEmail) {
      await bounded(signal, () => deliverEmail(structuredClone(channels.email), {
        deliveryId, run: structuredClone(run), signal
      }));
      state.delivery = "sent";
    }
  } catch {
    state.delivery = signal.aborted ? "uncertain" : "failed";
  } finally {
    close();
  }
  log(state, `email.${state.delivery}`);
}
