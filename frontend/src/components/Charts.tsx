import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Pie, PieChart } from 'recharts'
import { severities, type Run, type Task } from '../api/model'
import { findings, label, stageStats } from '../data/metrics'
import { useSelection } from '../data/useRuns'
import { Empty } from './ui'

export function Severity({ run }: { run: Run }) {
  const [focus, setFocus] = useState<string>()
  const navigate = useNavigate()
  const { link } = useSelection()
  const target = (severity: string) => {
    const to = link('/findings', run.workflowRunId)
    const params = new URLSearchParams(to.search)
    params.set('severity', severity)
    return { ...to, search: params.toString() }
  }
  const issues = findings(run.tasks)
  if (!issues?.length)
    return (
      <Empty>{issues ? 'No task-linked findings recorded' : 'Severity breakdown unavailable'}</Empty>
    )
  const data = severities.map((name, index) => ({
    name,
    value: issues.filter((i) => i.severity === name).length,
    fill: ['#ff707e', '#ffb553', '#508fff', '#33d7e9'][index],
    opacity: focus && focus !== name ? 0.35 : 1,
  }))
  const active = data.find((d) => d.name === focus)
  return (
    <div className="severity">
      <div className="donut" aria-hidden="true">
        <PieChart width={162} height={162} accessibilityLayer={false}>
          <Pie
            rootTabIndex={-1}
            data={data.filter((d) => d.value)}
            dataKey="value"
            nameKey="name"
            innerRadius={57}
            outerRadius={76}
            stroke="#101b30"
            strokeWidth={4}
            startAngle={90}
            endAngle={-270}
            isAnimationActive={false}
            onMouseEnter={(d) => setFocus(d.name)}
            onMouseLeave={() => setFocus(undefined)}
            onClick={(d) => {
              if (d.name) void navigate(target(d.name))
            }}
          />
        </PieChart>
        <div>
          <strong>{active?.value ?? issues.length}</strong>
          {label(active?.name ?? 'findings')}
        </div>
      </div>
      <div className="flex-1">
        {data.map((d) => (
          <Link
            key={d.name}
            className="legend"
            to={target(d.name)}
            onFocus={() => setFocus(d.name)}
            onBlur={() => setFocus(undefined)}
            onMouseEnter={() => setFocus(d.name)}
            onMouseLeave={() => setFocus(undefined)}
          >
            <i style={{ background: d.fill }} />
            {label(d.name)}
            <strong className="ml-auto">{d.value}</strong>
          </Link>
        ))}
      </div>
    </div>
  )
}
const taskColors: Record<Task['status'], string> = {
  succeeded: '#34d399',
  failed: '#ff707e',
  waiting: '#ffbe57',
  running: '#508fff',
  skipped: '#a9bad0',
  pending: '#7e97bb',
  retrying: '#38d5e5',
}
export function Outcomes({ tasks }: { tasks?: Task[] }) {
  if (!tasks?.length) return <Empty>{tasks ? 'No tasks recorded' : 'Task outcomes unavailable'}</Empty>
  const groups = Object.entries(taskColors)
    .map(([status, color]) => ({ status, color, n: tasks.filter((t) => t.status === status).length }))
    .filter((g) => g.n)
  return (
    <>
      <p className="muted text-xs">
        <strong className="number mr-2">{tasks.length}</strong>Planned tasks
      </p>
      <div className="outcome" aria-hidden="true">
        {groups.map((g) => (
          <div key={g.status} style={{ background: g.color, flex: g.n }} />
        ))}
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-2">
        {groups.map((g) => (
          <div key={g.status} className="legend">
            <i style={{ background: g.color }} />
            {label(g.status)}
            <strong className="ml-auto">{g.n}</strong>
          </div>
        ))}
      </div>
    </>
  )
}
export function AgentEvents({ run }: { run: Run }) {
  const list = stageStats(run)
  if (!run.agents) return <Empty>Agent activity unavailable</Empty>
  const max = Math.max(1, ...run.agents.map((a) => a.events))
  return (
    <div className="grid gap-3.5">
      {list.map(({ stage, name, events }) => (
        <div className="duration" key={stage}>
          <span>{name}</span>
          <div className="track">
            <div style={{ width: `${((events ?? 0) * 100) / max}%` }} />
          </div>
          <strong>{events} events</strong>
        </div>
      ))}
    </div>
  )
}
