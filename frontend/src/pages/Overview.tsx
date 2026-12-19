import {
  Activity,
  AlarmClock,
  ArrowRight,
  ChartNoAxesColumn,
  ChartPie,
  CircleAlert,
  CircleX,
  Clock3,
  Files,
  GitPullRequest,
  History,
  ShieldCheck,
} from 'lucide-react'
import { agents, type Run } from '../api/model'
import { date, metrics } from '../data/metrics'
import { DataList, Jump, Panel, Value, WorkSummary } from '../components/ui'
import { AgentEvents, Outcomes, Severity } from '../components/Charts'
import { Events } from '../components/Events'

export function Overview({ run }: { run: Run }) {
  const m = metrics(run)
  const cards = [
    ['Findings', m.findings, Files, 'blue'],
    ['Verified candidates', m.verified, ShieldCheck, 'green'],
    ['Failed tasks', m.failed, CircleX, 'red'],
    ['Unresolved tasks', m.unresolved, CircleAlert, 'amber'],
  ] as const
  return (
    <>
      <div className="run-strip">
        <span>
          <Clock3 size={15} /> {m.checkpointOnly ? 'To checkpoint' : 'Duration'}{' '}
          <strong>{m.elapsed}</strong>
        </span>
        <span>
          <AlarmClock size={15} />
          Started {date(run.startedAt)}
        </span>
        {run.endedAt === null && <span>Saved status · Checking every 10s while visible</span>}
        {run.stage && (
          <span>
            <GitPullRequest size={15} />
            {run.stage === 'done'
              ? run.endedAt
                ? 'Finalized'
                : 'Awaiting finalization'
              : agents[run.stage]}
          </span>
        )}
      </div>
      <div className="cards">
        {cards.map(([name, n, Icon, tone]) => (
          <section className="panel metric" key={name}>
            <div>
              <p>{name}</p>
              <div className="number">
                <Value n={n} />
              </div>
            </div>
            <span className={tone}>
              <Icon size={20} />
            </span>
          </section>
        ))}
      </div>
      <div className="split">
        <Panel
          title="Task-linked findings by severity"
          icon={ChartPie}
          action={<Jump to="/findings">Findings →</Jump>}
        >
          <Severity run={run} />
        </Panel>
        <Panel
          title="Task outcomes"
          icon={ChartNoAxesColumn}
          action={<Jump to="/repairs">Repairs →</Jump>}
        >
          <Outcomes tasks={run.tasks} />
        </Panel>
        <Panel title="Agent events" icon={Activity} action={<Jump to="/agents">Activity →</Jump>}>
          <AgentEvents run={run} />
        </Panel>
        <Panel title="Recovery" icon={History} action={<Jump to="/recovery">View recovery →</Jump>}>
          <DataList
            rows={[
              ['Task retries', <Value n={m.retries} />],
              ['Verified after retry', <Value n={m.recovered} />],
              ['Workflow resumptions', <Value n={m.resumes} />],
              ['Last checkpoint', date(run.recovery?.checkpointAt)],
            ]}
          />
        </Panel>
      </div>
      <WorkSummary run={run} />
      <Panel
        title="Recent activity"
        icon={Activity}
        action={
          <Jump to="/timeline">
            <span className="flex gap-2 items-center">
              Full timeline <ArrowRight size={14} />
            </span>
          </Jump>
        }
      >
        <Events events={run.events?.slice(-5).reverse()} compact />
      </Panel>
    </>
  )
}
