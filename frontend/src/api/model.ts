import { z } from 'zod'

// Public projections from docs/api-contract.md. Never import server types or pass
// raw JSON to components. Zod strips fields outside these allowlists.
export const stages = ['scan', 'plan', 'repair', 'verify', 'report'] as const
export type Stage = (typeof stages)[number]
export const agents = {
  scan: 'Repository Scanner',
  plan: 'Task Planner',
  repair: 'Code Repair',
  verify: 'Quality Verifier',
  report: 'Morning Report Generator',
}
export const agentIds = [
  'repository-scanner',
  'task-planner',
  'code-repair',
  'quality-verifier',
  'morning-report-generator',
] as const
export type AgentName = (typeof agentIds)[number]
export const agentStage = (name: AgentName) => stages[agentIds.indexOf(name)]
export const severities = ['critical', 'high', 'medium', 'low'] as const
export const runId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,79}$/)
  .refine((id) => !/^(con|nul|prn|aux|com\d|lpt\d)$/.test(id))
const utc = z.iso.datetime({ precision: 3 })
const uuid = z.uuid()
const count = z.number().int().nonnegative()
const status = z.enum(['pending', 'running', 'retrying', 'succeeded', 'failed', 'skipped', 'waiting'])
const delivery = z.enum(['disabled', 'pending', 'sending', 'sent', 'failed', 'uncertain'])
const attempt = z.object({ taskId: uuid, retryCount: count })
export type Attempt = z.infer<typeof attempt>
const step = z.union([
  z.strictObject({ agent: z.enum(['repository-scanner', 'task-planner', 'morning-report-generator']) }),
  attempt.extend({ agent: z.enum(['code-repair', 'quality-verifier']) }),
])
const problem = z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), retryable: z.boolean() })
export const errorSchema = z.object({
  error: z.object({
    code: z.enum([
      'INVALID_REQUEST',
      'INVALID_QUERY',
      'INVALID_RUN_ID',
      'FORBIDDEN',
      'ROUTE_NOT_FOUND',
      'RUN_NOT_FOUND',
      'NO_RUNS',
      'METHOD_NOT_ALLOWED',
      'REPORT_NOT_READY',
      'STALE_CURSOR',
      'DATA_UNAVAILABLE',
      'INTERNAL_ERROR',
    ]),
    message: z.string(),
  }),
})
export type ErrorCode = z.infer<typeof errorSchema>['error']['code']
export const healthSchema = z.object({ status: z.literal('ok'), checkedAt: utc })
const totals = z.object({ findings: count, tasks: count, verified: count, unresolved: count })
const identity = z.object({ workflowRunId: runId })
const summarySchema = identity.extend({
  repository: z
    .string()
    .max(256)
    .regex(/^[\w.-]+(?:\/[\w.-]+)?$/),
  branch: z
    .string()
    .max(256)
    .regex(/^[\w.-]+(?:\/[\w.-]+)*$/),
  mode: z.enum(['offline', 'live']),
  status: z.enum(['running', 'succeeded', 'partial', 'failed', 'cancelled']),
  stage: z.enum([...stages, 'done']),
  startedAt: utc,
  endedAt: utc.nullable(),
  totals: totals.nullable(),
})
export type Summary = z.infer<typeof summarySchema>
export const runsSchema = z.object({ items: z.array(summarySchema), nextCursor: runId.nullable() })
export const runSchema = summarySchema.extend({
  workflowId: z.string(),
  baseCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
  nextStep: step.nullable(),
  delivery,
})
export type RunResponse = z.infer<typeof runSchema>
export const reportSchema = identity.extend({
  generatedAt: utc,
  summary: z.string().nullable(),
  metrics: totals.extend({
    unplanned: count,
    repairAttempts: count,
    verificationAttempts: count,
    taskRetries: count,
    retryEvents: count,
    recordedErrors: count,
    elapsedToCheckpointMs: count.nullable(),
  }),
  verified: z.array(attempt),
  unresolved: z.array(attempt),
  errors: z.array(problem),
  nextSteps: z.array(z.string().nullable()),
})
export const agentsSchema = identity.extend({
  agents: z
    .array(
      z.object({
        agent: z.enum(agentIds),
        events: count,
        failedEvents: count,
        retryEvents: count,
        lastStatus: status.nullable(),
        lastAt: utc.nullable(),
      }),
    )
    .length(5)
    .refine((items) => items.every((item, i) => item.agent === agentIds[i])),
})
const outcome = z.enum(['succeeded', 'failed'])
const check = z.object({
  name: z.enum([
    'identity',
    'file-scope',
    'base-snapshot',
    'patch-integrity',
    'expected-change',
    'formatting',
    'typescript',
    'automated-tests',
    'regression',
    'sonarqube',
  ]),
  status: z.enum(['passed', 'failed', 'skipped']),
})
const task = attempt
  .extend({
    issue: z.object({
      issueId: uuid,
      severity: z.enum(severities),
      filePath: z
        .string()
        .max(512)
        .refine(
          (path) =>
            !/[\\:\p{Cc}]/u.test(path) &&
            path.split('/').every((part) => part && part !== '.' && part !== '..'),
        )
        .nullable()
        .catch(null),
      line: count.positive().nullable(),
      detectedAt: utc,
    }),
    objective: z
      .enum([
        'Trim trailing whitespace',
        'Remove redundant empty TypeScript statement',
        'Fix documentation typo',
      ])
      .nullable()
      .catch(null),
    status,
    maxRetries: count,
    createdAt: utc,
    updatedAt: utc,
    error: problem.nullable(),
    repairStatus: outcome.nullable(),
    verification: z.object({ status: outcome, checks: z.array(check) }).nullable(),
  })
  .refine((t) => t.retryCount <= t.maxRetries)
export type Task = z.infer<typeof task>
export const tasksSchema = identity.extend({ tasks: z.array(task) })
const event = z.object({ eventId: uuid, timestamp: utc, step, status, error: problem.nullable() })
export type Event = z.infer<typeof event>
export const eventsSchema = identity.extend({ items: z.array(event), nextCursor: uuid.nullable() })
export const recoverySchema = identity.extend({
  phase: z.enum(['after_superstep', 'waiting', 'failed', 'finished']),
  checkpointAt: utc,
  nextStep: step.nullable(),
  workflowResumedAt: z.array(utc),
  recovery: z
    .object({
      recovered: z.array(z.object({ taskId: uuid, failedAttempt: count, verifiedAttempt: count })),
      resumptions: z.array(
        z.object({ agent: z.enum(agentIds), timestamp: utc, taskId: uuid.nullable() }),
      ),
    })
    .nullable(),
})
export const emailSchema = identity.extend({
  delivery,
  digest: z.union([
    z.object({ status: z.enum(['not_found', 'uncertain']), attempts: z.null(), updatedAt: z.null() }),
    z.object({
      status: z.enum(['in_progress', 'accepted', 'partial', 'failed', 'uncertain']),
      attempts: count.max(3),
      updatedAt: utc,
    }),
  ]),
})

// Joined view. An omitted resource failed independently. null report means 409 REPORT_NOT_READY.
export type Run = RunResponse & {
  tasks?: Task[]
  events?: Event[]
  agents?: z.infer<typeof agentsSchema>['agents']
  report?: z.infer<typeof reportSchema> | null
  recovery?: z.infer<typeof recoverySchema>
  email?: z.infer<typeof emailSchema>
  unavailable?: string[]
}
