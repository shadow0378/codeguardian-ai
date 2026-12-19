// Explicit demonstration data and contract test fixtures only. No production fallback.
import { ApiError } from './api/client'
import { agentIds, type Event, type Run, type RunResponse, type Task } from './api/model'

const at = (seconds: number) => new Date(Date.UTC(2026, 5, 14, 2, 0, seconds)).toISOString()
const uuid = (kind: number, n: number) => `${kind}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const meta = {
  repository: 'binary-bandits/example-service',
  branch: 'main',
  baseCommit: 'a'.repeat(40),
  mode: 'offline',
  workflowId: 'codeguardian-night-shift',
  nextStep: null,
  stage: 'done',
} as const
const totals = { findings: 8, tasks: 6, verified: 4, unresolved: 2 }
export const history: RunResponse[] = [
  {
    ...meta,
    workflowRunId: 'demo-0614',
    startedAt: at(0),
    endedAt: at(496),
    status: 'partial',
    delivery: 'sent',
    totals,
  },
  {
    ...meta,
    workflowRunId: 'demo-0613',
    startedAt: at(-86400),
    endedAt: at(-86338),
    status: 'failed',
    delivery: 'disabled',
    totals: null,
  },
]
const tasks: Task[] = (['critical', 'high', 'high', 'medium', 'medium', 'low'] as const).map(
  (severity, i) => ({
    issue: {
      issueId: uuid(2, i),
      severity,
      filePath: `src/${['session', 'queue', 'export', 'time', 'import', 'worker'][i]}.ts`,
      line: 19 + i * 7,
      detectedAt: at(52),
    },
    taskId: uuid(1, i),
    objective: 'Remove redundant empty TypeScript statement',
    retryCount: i === 1 ? 1 : 0,
    maxRetries: 2,
    status: i === 5 ? 'waiting' : i === 4 ? 'failed' : 'succeeded',
    createdAt: at(81),
    updatedAt: at(470),
    error:
      i >= 4 ? { code: i === 5 ? 'AUTHORIZATION_REQUIRED' : 'CHECK_FAILED', retryable: false } : null,
    repairStatus: i === 5 ? null : 'succeeded',
    verification:
      i === 5
        ? null
        : {
            status: i === 4 ? 'failed' : 'succeeded',
            checks: [
              { name: 'typescript', status: 'passed' },
              { name: 'automated-tests', status: i === 4 ? 'failed' : 'passed' },
            ],
          },
  }),
)
const events: Event[] = []
function record(time: number, step: Event['step'], status: Event['status']) {
  events.push({ eventId: uuid(3, events.length), timestamp: at(time), step, status, error: null })
}
record(0, { agent: 'repository-scanner' }, 'running')
record(57, { agent: 'repository-scanner' }, 'succeeded')
record(58, { agent: 'task-planner' }, 'running')
record(81, { agent: 'task-planner' }, 'succeeded')
let time = 82
for (const task of tasks) {
  for (let retryCount = 0; retryCount <= task.retryCount; retryCount++) {
    const attempt = { taskId: task.taskId, retryCount }
    const repair = { agent: 'code-repair', ...attempt } as const
    const verify = { agent: 'quality-verifier', ...attempt } as const
    if (retryCount) record(time, repair, 'retrying')
    record(time, repair, 'running')
    if (!task.repairStatus) {
      record(470, repair, 'waiting')
      continue
    }
    record((time += 28), repair, 'succeeded')
    if (time === 110) time = 172
    record(time, verify, 'running')
    record(
      (time += 26),
      verify,
      retryCount === task.retryCount && task.status === 'succeeded' ? 'succeeded' : 'failed',
    )
  }
}
record(471, { agent: 'morning-report-generator' }, 'running')
record(495, { agent: 'morning-report-generator' }, 'succeeded')
const attempt = ({ taskId, retryCount }: Task) => ({ taskId, retryCount })
export function example(workflowRunId: string): Run {
  const header = history.find((h) => h.workflowRunId === workflowRunId)
  if (!header) throw new ApiError('RUN_NOT_FOUND')
  const failed = header.status === 'failed'
  const timeline: Event[] = failed
    ? [
        {
          eventId: uuid(3, 99),
          step: { agent: 'repository-scanner' },
          timestamp: at(-86338),
          status: 'failed',
          error: null,
        },
      ]
    : events
  const agents = agentIds.map((agent) => {
    const list = timeline.filter((event) => event.step.agent === agent)
    return {
      agent,
      events: list.length,
      failedEvents: list.filter((e) => e.status === 'failed').length,
      retryEvents: list.filter((e) => e.status === 'retrying').length,
      lastStatus: list.at(-1)?.status ?? null,
      lastAt: list.at(-1)?.timestamp ?? null,
    }
  })
  return {
    ...header,
    tasks: failed ? [] : tasks,
    events: timeline,
    agents,
    report: failed
      ? null
      : {
          workflowRunId,
          generatedAt: at(495),
          summary: 'Partial checkpoint: 4 verified repairs, 2 unresolved tasks, 3 recorded errors.',
          metrics: {
            ...totals,
            unplanned: 2,
            repairAttempts: 6,
            verificationAttempts: 6,
            taskRetries: 1,
            retryEvents: 1,
            recordedErrors: 3,
            elapsedToCheckpointMs: 471000,
          },
          errors: [
            { code: 'CHECK_FAILED', retryable: true },
            { code: 'CHECK_FAILED', retryable: false },
            { code: 'AUTHORIZATION_REQUIRED', retryable: false },
          ],
          verified: tasks.slice(0, 4).map(attempt),
          unresolved: tasks.slice(4).map(attempt),
          nextSteps: [
            'Investigate src/import.ts before another attempt.',
            'Resolve the outstanding prerequisite for src/worker.ts.',
            'Review 2 recorded finding(s) without a task.',
          ],
        },
    recovery: {
      workflowRunId,
      phase: failed ? 'failed' : 'waiting',
      checkpointAt: failed ? at(-86338) : at(471),
      nextStep: null,
      workflowResumedAt: failed ? [] : [at(172)],
      recovery: failed
        ? null
        : {
            recovered: [{ taskId: tasks[1].taskId, failedAttempt: 0, verifiedAttempt: 1 }],
            resumptions: [],
          },
    },
    email: {
      workflowRunId,
      delivery: header.delivery,
      digest: failed
        ? { status: 'not_found', attempts: null, updatedAt: null }
        : { status: 'accepted', attempts: 1, updatedAt: at(496) },
    },
  }
}
