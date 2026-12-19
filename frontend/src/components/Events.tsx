import { agentStage, agents, type Event } from '../api/model'
import { date } from '../data/metrics'
import { Badge, Empty, ProblemNote } from './ui'

export function Events({ events, compact = false }: { events?: Event[]; compact?: boolean }) {
  if (!events?.length)
    return <Empty>{events ? 'No matching events' : 'Event history unavailable'}</Empty>
  return (
    <ol>
      {events.map(({ eventId, timestamp, step, status, error }) => (
        <li className="event" key={eventId}>
          <time dateTime={timestamp}>
            {compact ? timestamp.slice(11, 19) + ' UTC' : date(timestamp)}
          </time>
          <div>
            {agents[agentStage(step.agent)]}
            {'taskId' in step && (
              <div className="muted text-xs">
                <code>{step.taskId}</code> · Attempt {step.retryCount + 1}
              </div>
            )}
            {!compact && error && <ProblemNote code={error.code} />}
          </div>
          <Badge status={status} />
        </li>
      ))}
    </ol>
  )
}
