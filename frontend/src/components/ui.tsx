import type { ReactNode } from 'react'
import { CircleCheck, CircleDashed, CircleX, Clock3, TriangleAlert, type LucideIcon } from 'lucide-react'
import { Link } from 'react-router-dom'
import { label, metrics } from '../data/metrics'
import type { Run } from '../api/model'
import { useSelection } from '../data/useRuns'

export function Badge({ status }: { status?: string }) {
  const [tone, Icon] = style(status)
  return (
    <span className={`badge ${tone}`}>
      <Icon size={13} />
      {label(status)}
    </span>
  )
}
function style(status?: string): [string, LucideIcon] {
  switch (status) {
    case 'succeeded':
    case 'verified':
    case 'accepted':
    case 'passed':
      return ['green', CircleCheck]
    case 'failed':
    case 'verification failed':
    case 'critical':
    case 'invalid':
      return ['red', CircleX]
    case 'high':
    case 'partial':
    case 'unresolved':
    case 'waiting':
    case 'uncertain':
    case 'retrying':
    case 'interrupted':
      return ['amber', TriangleAlert]
    case 'proposed':
    case 'pending':
    case 'running':
    case 'in_progress':
    case 'sending':
    case 'resumed':
    case 'medium':
      return ['blue', Clock3]
    default:
      return ['muted', CircleDashed]
  }
}
const problemNotes = new Map([
  ['UNSUPPORTED_TASK', 'This task is outside the supported repair scope.'],
  ['UNSUPPORTED_FILE', 'This file type does not support automated repair.'],
  ['AUTHORIZATION_REQUIRED', 'Waiting for a workspace grant and trusted checks.'],
  ['MISSING_PATCH', 'The required patch is missing.'],
  ['INVALID_ARTIFACT', 'The recorded repair artifact could not be validated.'],
  ['MISSING_EVIDENCE', 'Required workflow evidence is missing.'],
  ['EVIDENCE_MISMATCH', 'Recorded verification evidence does not match the attempt.'],
  ['CHECK_UNAVAILABLE', 'A required verification check is unavailable.'],
])
export function ProblemNote({ code }: { code: string }) {
  return (
    <p className="muted">
      <code>{code}</code> {problemNotes.get(code)}
    </p>
  )
}
export function Panel({
  title,
  children,
  action,
  icon: Icon,
  className = '',
}: {
  title: string
  children: ReactNode
  action?: ReactNode
  icon?: LucideIcon
  className?: string
}) {
  return (
    <section className={`panel ${className}`}>
      <div className="section-head">
        <h2>
          {Icon && <Icon size={18} />}
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  )
}
export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>
}
export function WorkSummary({ run }: { run: Run }) {
  const m = metrics(run)
  return (
    <Panel title="Repair and repository evidence">
      <div className="split">
        <DataList
          rows={[
            ['Findings detected', <Value n={m.findings} />],
            ['Tasks generated', <Value n={m.tasks} />],
            ['Repairs proposed · recorded current attempts', <Value n={m.proposed} />],
            ['Repairs verified · report', <Value n={m.verified} />],
          ]}
        />
        <DataList
          rows={[
            ['Changes applied', 'Not reported'],
            ['Changes committed', 'Not reported'],
            ['Changes merged', 'Not reported'],
          ]}
        />
      </div>
      <p className="muted mt-5">
        A successful repair produces a proposal. Verification does not mean a repository change was
        applied.
      </p>
    </Panel>
  )
}
export function Value({ n }: { n?: number | null }) {
  return n == null ? (
    <span className="muted text-sm font-medium">Unavailable</span>
  ) : (
    <>{n.toLocaleString()}</>
  )
}
export function Jump({ to, children }: { to: string; children: ReactNode }) {
  const { link } = useSelection()
  return (
    <Link className="jump" to={link(to)}>
      {children}
    </Link>
  )
}
export function DataList({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="facts">
      {rows.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value ?? 'Unavailable'}</dd>
        </div>
      ))}
    </dl>
  )
}
