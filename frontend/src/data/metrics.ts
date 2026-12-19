import { agentStage, agents, stages, type Attempt, type Run, type Task } from '../api/model'

export function duration(ms?: number | null) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return 'Unavailable'
  if (ms < 1000) return `${ms} ms`
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  return [
    seconds >= 3600 ? `${Math.floor(seconds / 3600)}h` : '',
    `${Math.floor(seconds / 60) % 60}m`,
    `${seconds % 60}s`,
  ]
    .filter(Boolean)
    .join(' ')
}
export const date = (value?: string | number | null) =>
  value
    ? new Date(value).toLocaleString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZone: 'UTC',
      }) + ' UTC'
    : 'Unavailable'
export const label = (value?: string) =>
  value ? value.replace(/[._]/g, ' ').replace(/^./, (x) => x.toUpperCase()) : 'Unavailable'
export function stageStats(run: Run) {
  return stages.map((stage) => {
    const activity = run.agents?.find((item) => agentStage(item.agent) === stage)
    return {
      stage,
      name: agents[stage],
      events: activity?.events,
      status: activity?.lastStatus ?? undefined,
      retries: activity?.retryEvents,
      failures: activity?.failedEvents,
      lastAt: activity?.lastAt,
      outcomes: run.events?.filter((event) => agentStage(event.step.agent) === stage),
    }
  })
}
export function sameAttempt(a: Attempt, b: Attempt) {
  return a.taskId === b.taskId && a.retryCount === b.retryCount
}
export function findings(tasks?: Task[]) {
  return tasks && [...new Map(tasks.map((t) => [t.issue.issueId, t.issue])).values()]
}
export function metrics(run: Run) {
  const { report, tasks, recovery } = run
  const totals = report?.metrics ?? run.totals
  const elapsed = run.endedAt ? Date.parse(run.endedAt) - Date.parse(run.startedAt) : undefined
  return {
    elapsed: duration(elapsed ?? report?.metrics.elapsedToCheckpointMs),
    checkpointOnly: elapsed == null && report?.metrics.elapsedToCheckpointMs != null,
    findings: totals?.findings,
    tasks: totals?.tasks ?? tasks?.length,
    proposed: tasks?.some((t) => t.repairStatus !== null)
      ? tasks.filter((t) => t.repairStatus === 'succeeded').length
      : undefined,
    verified: totals?.verified,
    failed: tasks?.filter((t) => t.status === 'failed').length,
    unresolved: totals?.unresolved,
    retries: report?.metrics.taskRetries ?? tasks?.reduce((sum, t) => sum + t.retryCount, 0),
    resumes: recovery?.workflowResumedAt.length,
    recovered: recovery?.recovery?.recovered.length,
  }
}
