import { CheckCircle2, FileText, History, ListChecks, Mail, Milestone, RotateCcw } from 'lucide-react'
import { agentStage, agents, type Attempt, type Run } from '../api/model'
import { date, label, metrics, sameAttempt } from '../data/metrics'
import { Badge, DataList, Empty, Jump, Panel, Value, WorkSummary } from '../components/ui'

export function Recovery({ run }: { run: Run }) {
  const snapshot = run.recovery
  const m = metrics(run)
  if (!snapshot)
    return (
      <Panel title="Recovery">
        <Empty>Recovery data unavailable</Empty>
      </Panel>
    )
  const { workflowResumedAt, recovery, nextStep } = snapshot
  const last = workflowResumedAt.at(-1)
  const before = last && run.events?.findLast((e) => e.timestamp < last)
  const after = last && run.events?.find((e) => e.timestamp >= last)
  return (
    <>
      {last && (
        <section className="panel continuity">
          <div className="section-head">
            <h2>
              <RotateCcw size={18} />
              Latest host resume
            </h2>
            <time>{date(last)}</time>
          </div>
          <div className="split">
            {[before, after].map((event, i) => (
              <div key={i}>
                <div className="eyebrow">
                  {i ? 'First agent event at or after resume' : 'Last agent event before resume'}
                </div>
                {event ? (
                  <>
                    <h3>{agents[agentStage(event.step.agent)]}</h3>
                    <p>
                      {date(event.timestamp)} · {label(event.status)}
                    </p>
                  </>
                ) : (
                  <p>Not recorded</p>
                )}
              </div>
            ))}
          </div>
          <p className="mt-4">
            Interruption time and cause are not reported. A host resume entry does not prove successful
            recovery.
          </p>
        </section>
      )}
      <Panel
        title="Host resume history"
        icon={History}
        action={<Jump to="/timeline">Agent timeline →</Jump>}
      >
        <p className="muted">
          Logical run · <code>{run.workflowRunId}</code>
        </p>
        {workflowResumedAt.length ? (
          <ol className="rail">
            {workflowResumedAt.map((at, i) => (
              <li key={i}>
                <span className="marker">
                  <RotateCcw size={18} />
                </span>
                <h3>Host resume recorded</h3>
                <time>{date(at)}</time>
              </li>
            ))}
          </ol>
        ) : (
          <Empty>No host resumes recorded</Empty>
        )}
      </Panel>
      <div className="split">
        <Panel title="Latest application checkpoint" icon={Milestone}>
          <DataList
            rows={[
              ['Created', date(snapshot.checkpointAt)],
              ['Phase', label(snapshot.phase)],
              ['Next recorded step', nextStep ? agents[agentStage(nextStep.agent)] : 'None recorded'],
            ]}
          />
          {nextStep && 'taskId' in nextStep && (
            <p className="mt-3">
              <code>{nextStep.taskId}</code> · Attempt {nextStep.retryCount + 1}
            </p>
          )}
        </Panel>
        <Panel title="Retries and resumptions" icon={RotateCcw}>
          <DataList
            rows={[
              ['Host resume entries', <Value n={m.resumes} />],
              ['Task retries', <Value n={m.retries} />],
              ['Retry events', <Value n={run.report?.metrics.retryEvents} />],
              ['Verified after retry', <Value n={m.recovered} />],
              ['Waiting → running', <Value n={recovery?.resumptions.length} />],
            ]}
          />
          {recovery?.recovered.map((item) => (
            <p className="mt-4 muted" key={item.taskId}>
              <code>{item.taskId}</code> · Failed attempt {item.failedAttempt + 1} → verified attempt{' '}
              {item.verifiedAttempt + 1}
            </p>
          ))}
          {recovery?.resumptions.map((item, i) => (
            <p key={i} className="mt-4 muted">
              {agents[agentStage(item.agent)]} · {date(item.timestamp)} · Waiting → running{' '}
              {item.taskId && <code>{item.taskId}</code>}
            </p>
          ))}
        </Panel>
      </div>
    </>
  )
}

function TaskList({ run, items }: { run: Run; items?: Attempt[] }) {
  if (!items?.length) return <Empty>{items ? 'None recorded' : 'Task details unavailable'}</Empty>
  return items.map((item) => {
    const task = run.tasks?.find((t) => sameAttempt(item, t))
    return (
      <div key={`${item.taskId}-${item.retryCount}`} className="row">
        <div>
          <strong>{task?.objective ?? 'Objective unavailable'}</strong>
          <p>
            <code>{task?.issue.filePath ?? 'Location unavailable'}</code>
          </p>
          <p>
            <code>{item.taskId}</code> · Attempt {item.retryCount + 1}
          </p>
          {task?.error && <code>{task.error.code}</code>}
        </div>
        <span>
          Task <Badge status={task?.status} />
        </span>
      </div>
    )
  })
}
export function MorningReport({ run }: { run: Run }) {
  const { report } = run
  const failed = run.tasks?.filter((t) => t.status === 'failed')
  if (!report)
    return (
      <>
        <Panel title="Morning briefing" icon={FileText}>
          <Empty>
            {report === null ? 'No report has been recorded for this run.' : 'Report unavailable'}
          </Empty>
        </Panel>
        <Panel title="Failed tasks">
          <TaskList run={run} items={failed} />
        </Panel>
      </>
    )
  return (
    <article className="briefing stack">
      <div className="panel lead">
        <div className="eyebrow">Morning briefing · {date(report.generatedAt)}</div>
        <h2>Overnight summary</h2>
        <p>{report.summary ?? 'Summary withheld'}</p>
        <p>
          Recorded errors: {report.metrics.recordedErrors} · Unplanned findings:{' '}
          {report.metrics.unplanned}
        </p>
        {report.errors.map((problem, i) => (
          <code className="mr-3" key={i}>
            {problem.code}
          </code>
        ))}
      </div>
      <Panel title="Recommended actions" icon={ListChecks}>
        {report.nextSteps.length ? (
          <ol className="actions">
            {report.nextSteps.map((text, i) => (
              <li key={i}>{text ?? 'Recommendation withheld'}</li>
            ))}
          </ol>
        ) : (
          <Empty>No actions recommended</Empty>
        )}
      </Panel>
      <WorkSummary run={run} />
      <Panel
        title="Verified candidates"
        icon={CheckCircle2}
        action={<Jump to="/repairs">Repair evidence →</Jump>}
      >
        <TaskList run={run} items={report.verified} />
      </Panel>
      <div className="split">
        <Panel title="Failed tasks">
          <TaskList run={run} items={failed} />
        </Panel>
        <Panel title="Other unresolved work">
          <TaskList
            run={run}
            items={report.unresolved.filter((item) => !failed?.some((t) => sameAttempt(t, item)))}
          />
        </Panel>
      </div>
    </article>
  )
}
export function EmailStatus({ run }: { run: Run }) {
  const digest = run.email?.digest
  const delivery = run.email?.delivery ?? run.delivery
  return (
    <>
      <div className="split">
        <Panel title="Workflow receipt" icon={Mail}>
          <DataList
            rows={[
              ['State', <Badge status={delivery} />],
              ['Report generated', date(run.report?.generatedAt)],
            ]}
          />
          <p className="muted mt-6">
            {delivery === 'sent'
              ? 'Sent means the workflow callback resolved, not that a message reached an inbox.'
              : delivery === 'uncertain'
                ? 'The workflow handoff is uncertain.'
                : 'This receipt is separate from the SMTP record.'}
          </p>
        </Panel>
        <Panel title="SMTP acceptance" icon={CheckCircle2}>
          {digest ? (
            <DataList
              rows={[
                ['Digest record', <Badge status={digest.status} />],
                ['Attempts', <Value n={digest.attempts} />],
                ['Record updated', date(digest.updatedAt)],
              ]}
            />
          ) : (
            <Empty>Acceptance record unavailable</Empty>
          )}
        </Panel>
      </div>
      <div className="panel muted">
        {digest?.status === 'uncertain'
          ? 'SMTP acceptance is uncertain. '
          : digest?.status === 'partial'
            ? 'Only some recipients were accepted. '
            : digest?.status === 'not_found'
              ? 'No digest claim was found. '
              : ''}
        SMTP acceptance does not confirm inbox delivery.
      </div>
    </>
  )
}
