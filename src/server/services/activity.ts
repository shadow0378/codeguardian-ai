import type { Records } from "../../agents/morning-report/checkpoint.js";
import type { AgentStep } from "../../types.js";
import { agents, type RunState } from "../../workflow/types.js";
import type { AgentActivity, AgentsResponse, EventsResponse, PageRequest, RecoveryResponse } from "../contracts.js";
import { requireData } from "../errors.js";
import { attempt, problem } from "./tasks.js";
import { page } from "./runs.js";

export function publicStep(step: AgentStep): AgentStep {
  if ("taskId" in step) return { agent: step.agent, ...attempt(step) };
  return { agent: step.agent };
}

export function activity({ checkpoint, timeline }: Records): AgentsResponse {
  const rows = Object.values(agents).map((agent): AgentActivity => {
    const events = timeline.filter(event => event.step.agent === agent);
    const last = events.at(-1);
    return { agent, events: events.length, failedEvents: events.filter(e => e.status === "failed").length,
      retryEvents: events.filter(e => e.status === "retrying").length,
      lastStatus: last?.status ?? null, lastAt: last?.timestamp ?? null };
  });
  return { workflowRunId: checkpoint.run.workflowRunId, agents: rows };
}

export function events({ checkpoint, timeline }: Records, query: PageRequest): EventsResponse {
  const { items, nextCursor } = page(timeline, query, event => event.eventId);
  return { workflowRunId: checkpoint.run.workflowRunId, nextCursor,
    items: items.map(({ eventId, timestamp, step, status, error }) => ({
      eventId, timestamp, step: publicStep(step), status, error: error ? problem(error) : null
    })) };
}

export function recovery({ checkpoint, logs, channels }: RunState): RecoveryResponse {
  const { run, phase, createdAt, nextStep, tasks } = checkpoint;
  const workflowResumedAt = logs.filter(row => {
    requireData(typeof row.kind === "string" && typeof row.at === "string");
    return row.kind === "workflow.resumed";
  }).map(row => row.at);
  const result = { workflowRunId: run.workflowRunId, phase, checkpointAt: createdAt,
    nextStep: nextStep && publicStep(nextStep), workflowResumedAt };
  if (!channels) return { ...result, recovery: null };
  const { recovered, resumptions } = channels.dashboard.recovery;
  const verified = new Map<string, number>(channels.dashboard.report.verified.map(t => [t.taskId, t.retryCount]));
  const known = new Set<string>(tasks.map(t => t.taskId));
  return { ...result, recovery: {
    recovered: recovered.map(({ taskId, failedAttempt, verifiedAttempt }) => {
      requireData(failedAttempt < verifiedAttempt && verified.get(taskId) === verifiedAttempt);
      return { taskId, failedAttempt, verifiedAttempt };
    }),
    resumptions: resumptions.map(({ agent, timestamp, taskId }) => {
      const taskAgent = agent === agents.repair || agent === agents.verify;
      requireData(taskAgent ? taskId !== undefined && known.has(taskId) : taskId === undefined);
      return { agent, timestamp, taskId: taskId ?? null };
    })
  } };
}
