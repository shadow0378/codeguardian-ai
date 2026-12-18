import type { AgentName, ExecutionStatus } from "../../types.js";
import type { Records } from "./checkpoint.js";
import { reconcile } from "./evidence.js";

interface Activity {
  agent: AgentName;
  events: number;
  lastStatus: ExecutionStatus;
  lastAt: string;
  failedEvents: number;
  retryEvents: number;
}

export function buildDashboard(records: Records, generatedAt: string) {
  const { checkpoint, timeline, repairs, verifications } = records;
  const { report, failures, recovered, unplanned } = reconcile(records, generatedAt);
  const activity = new Map<AgentName, Activity>();
  const resumptions: { agent: AgentName; timestamp: string; taskId?: string }[] = [];
  const waiting = new Set<string>();
  for (const { step, status, timestamp } of timeline) {
    const { agent } = step;
    const item = activity.get(agent) ?? { agent, events: 0, failedEvents: 0, retryEvents: 0, lastStatus: status, lastAt: timestamp };
    item.events++;
    item.lastAt = timestamp;
    item.lastStatus = status;
    if (status === "failed") item.failedEvents++;
    if (status === "retrying") item.retryEvents++;
    activity.set(agent, item);
    const key = "taskId" in step ? `${agent}:${step.taskId}:${step.retryCount}` : agent;
    if (status === "waiting") waiting.add(key);
    else if (waiting.delete(key) && status === "running") {
      resumptions.push({ agent, timestamp, ...("taskId" in step && { taskId: step.taskId }) });
    }
  }
  const retries = checkpoint.tasks.filter(t => t.retryCount > 0).map(({ taskId, retryCount, maxRetries }) => ({ taskId, retryCount, maxRetries }));
  const elapsed = Date.parse(checkpoint.createdAt) - Date.parse(checkpoint.run.startedAt);
  const metrics = {
    findings: new Set(checkpoint.issues.map(issue => issue.issueId)).size, unplanned,
    tasks: checkpoint.tasks.length, verified: report.verified.length, unresolved: report.unresolved.length,
    repairAttempts: repairs.size, verificationAttempts: verifications.size,
    taskRetries: retries.reduce((total, item) => total + item.retryCount, 0),
    retryEvents: timeline.filter(event => event.status === "retrying").length,
    recordedErrors: failures.length, elapsedToCheckpointMs: elapsed >= 0 ? elapsed : null
  };
  return {
    report, metrics, activity: [...activity.values()], retries, failures,
    recovery: { recovered, resumptions },
    checkpoint: { id: checkpoint.id, phase: checkpoint.phase, createdAt: checkpoint.createdAt, nextStep: checkpoint.nextStep }
  };
}

export type MorningDashboard = ReturnType<typeof buildDashboard>;
