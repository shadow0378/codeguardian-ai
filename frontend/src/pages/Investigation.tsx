import { useState, useTransition } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ArrowDown, ArrowRight, CircleDot, FileCode2, Repeat2, Wrench } from 'lucide-react'
import { agents, agentStage, severities, stages, type Run } from '../api/model'
import { date, findings, label, metrics, sameAttempt, stageStats } from '../data/metrics'
import { Badge, Empty, Panel, Value, WorkSummary, ProblemNote } from '../components/ui'
import { Events } from '../components/Events'

function useFilters() {
  const [query, setQuery] = useSearchParams()
  const [draft, setDraft] = useState(query)
  const [pending, startNavigation] = useTransition()
  // Control the fields immediately while the router catches up. Once it commits,
  // read the URL again so deep links and Back/Forward remain authoritative.
  const filters = pending ? draft : query
  function field(key: string) {
    return {
      value: filters.get(key) ?? '',
      onChange: (e: React.ChangeEvent<HTMLSelectElement | HTMLInputElement>) => {
        const next = new URLSearchParams(filters)
        if (e.target.value) next.set(key, e.target.value)
        else next.delete(key)
        setDraft(next)
        startNavigation(() => setQuery(next, { replace: true }))
      },
    }
  }
  return field
}
export function AgentActivity({ run }: { run: Run }) {
  const stats = stageStats(run)
  return (
    <>
      <Panel
        title="Workflow sequence"
        action={<span className="muted text-xs">Last recorded status</span>}
      >
        <ol className="flow">
          {stats.map(({ stage, name, status }, i) => (
            <li key={stage}>
              <a
                href={`#${stage}`}
                onClick={() => document.getElementById(stage)?.setAttribute('open', '')}
              >
                <span className="eyebrow">Agent 0{i + 1}</span>
                <strong>{name}</strong>
                <Badge status={status} />
              </a>
              {stage === 'repair' ? (
                <Repeat2 />
              ) : i < 4 ? (
                <>
                  <ArrowRight className="wide" />
                  <ArrowDown className="narrow" />
                </>
              ) : null}
            </li>
          ))}
        </ol>
      </Panel>
      <div className="panel">
        <p className="muted mb-3">
          Recorded events, not invocations. Per-agent duration is not reported.
        </p>
        {stats.map(({ stage, name, outcomes, events, retries, failures, lastAt }) => (
          <details id={stage} key={stage}>
            <summary>
              <strong>{name}</strong> · <Value n={events} /> events · <Value n={retries} /> retry events
              · <Value n={failures} /> failed events
            </summary>
            <p className="muted mb-3">Last event · {date(lastAt)}</p>
            <Events events={outcomes} />
          </details>
        ))}
      </div>
    </>
  )
}
export function Findings({ run }: { run: Run }) {
  const field = useFilters()
  const severity = field('severity'),
    search = field('q'),
    sort = field('sort')
  const issues = findings(run.tasks)
  const filtered = issues
    ?.filter(
      (i) =>
        (!severity.value || i.severity === severity.value) &&
        `${i.issueId} ${i.filePath ?? ''}`.toLowerCase().includes(search.value.trim().toLowerCase()),
    )
    .sort((a, b) =>
      sort.value === 'time'
        ? (b.detectedAt ?? '').localeCompare(a.detectedAt ?? '')
        : severities.indexOf(a.severity) - severities.indexOf(b.severity),
    )
  return (
    <Panel title="Task-linked findings" icon={CircleDot} action={<Value n={filtered?.length} />}>
      <p className="muted mb-4">
        Findings detected: <Value n={metrics(run).findings} /> · Without tasks:{' '}
        <Value n={run.report?.metrics.unplanned} />. Only findings linked to tasks have details.
      </p>
      <div className="filters">
        <input
          type="search"
          aria-label="Search findings"
          placeholder="Search issue ID or path"
          {...search}
        />
        <select aria-label="Severity" {...severity}>
          <option value="">All severities</option>
          {severities.map((s) => (
            <option value={s} key={s}>
              {label(s)}
            </option>
          ))}
        </select>
        <select aria-label="Sort findings" {...sort}>
          <option value="">Severity first</option>
          <option value="time">Newest first</option>
        </select>
      </div>
      {!filtered?.length ? (
        <Empty>
          {!issues
            ? 'Finding details unavailable'
            : issues.length
              ? 'No matching findings'
              : 'No task-linked findings recorded'}
        </Empty>
      ) : (
        filtered.map((i) => {
          const task = run.tasks?.find((t) => t.issue.issueId === i.issueId)
          return (
            <article key={i.issueId} className="row">
              <div className="grid gap-2">
                <div>
                  <Badge status={i.severity} />
                </div>
                <h3>{task?.objective ?? 'Objective unavailable'}</h3>
                <code>Issue · {i.issueId}</code>
                <code>
                  {i.filePath ?? 'Location unavailable'}
                  {i.filePath && i.line ? `:${i.line}` : ''}
                </code>
                {i.detectedAt && <small className="muted">{date(i.detectedAt)}</small>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {task ? (
                  <>
                    <code>{task.taskId}</code>
                    <Badge status={task.status} />
                    {run.report?.unresolved.some((item) => sameAttempt(item, task)) && (
                      <Badge status="unresolved" />
                    )}
                  </>
                ) : (
                  <span className="muted">{run.tasks ? 'No task planned' : 'Task unavailable'}</span>
                )}
              </div>
            </article>
          )
        })
      )}
    </Panel>
  )
}
export function Repairs({ run }: { run: Run }) {
  return (
    <>
      <WorkSummary run={run} />
      <Panel title="Current repair attempts" icon={Wrench}>
        <p className="muted mb-4">
          Report totals · <Value n={run.report?.metrics.repairAttempts} /> repair attempts ·{' '}
          <Value n={run.report?.metrics.verificationAttempts} /> verification attempts
        </p>
        {!run.tasks?.length && (
          <Empty>{run.tasks ? 'No tasks recorded' : 'Task details unavailable'}</Empty>
        )}
        {run.tasks?.map((task) => {
          const check = task.verification
          const verified = run.report?.verified.some((item) => sameAttempt(item, task))
          const unresolved = run.report?.unresolved.some((item) => sameAttempt(item, task))
          return (
            <article key={task.taskId} className="record">
              <h3>
                <code>{task.taskId}</code> {task.objective ?? 'Objective unavailable'}
              </h3>
              <div className="mt-4 grid gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  <span>
                    Task <Badge status={task.status} />
                  </span>
                  <strong>Attempt {task.retryCount + 1}</strong> · Retries {task.retryCount}/
                  {task.maxRetries}
                  <Badge
                    status={
                      task.repairStatus === 'succeeded'
                        ? 'proposed'
                        : task.repairStatus === 'failed'
                          ? 'failed'
                          : 'no repair result'
                    }
                  />
                  {verified ? (
                    <Badge status="verified" />
                  ) : unresolved ? (
                    <Badge status="unresolved" />
                  ) : null}
                </div>
                <p className="flex items-center gap-2">
                  <FileCode2 size={15} />
                  <code>{task.issue.filePath ?? 'Location unavailable'}</code>
                </p>
                {task.error && <ProblemNote code={task.error.code} />}
                {check ? (
                  <details>
                    <summary>Verification checks · {label(check.status)}</summary>
                    {check.checks.length ? (
                      check.checks.map((c, i) => (
                        <div className="row" key={i}>
                          {c.name}
                          <Badge status={c.status} />
                        </div>
                      ))
                    ) : (
                      <Empty>No checks recorded</Empty>
                    )}
                  </details>
                ) : (
                  <p className="muted">Checks unavailable</p>
                )}
              </div>
            </article>
          )
        })}
      </Panel>
    </>
  )
}
export function Timeline({ run }: { run: Run }) {
  const field = useFilters()
  const stage = field('stage'),
    status = field('status'),
    task = field('task')
  const statuses = new Set(run.events?.map((e) => e.status).filter(Boolean))
  const events = run.events?.filter(
    (e) =>
      (!stage.value || agentStage(e.step.agent) === stage.value) &&
      (!status.value || e.status === status.value) &&
      (!task.value ||
        ('taskId' in e.step && e.step.taskId.toLowerCase().includes(task.value.toLowerCase()))),
  )
  return (
    <Panel title="Event history" action={<Value n={events?.length} />}>
      <div className="filters">
        <select aria-label="Stage" {...stage}>
          <option value="">All stages</option>
          {stages.map((s) => (
            <option value={s} key={s}>
              {agents[s]}
            </option>
          ))}
        </select>
        <select aria-label="Status" {...status}>
          <option value="">All statuses</option>
          {[...statuses].map((s) => (
            <option value={s} key={s}>
              {label(s)}
            </option>
          ))}
        </select>
        <input type="search" placeholder="Filter by task ID" aria-label="Task ID" {...task} />
      </div>
      <Events events={events} />
    </Panel>
  )
}
