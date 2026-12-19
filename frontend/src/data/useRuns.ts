import { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useLocation, useSearchParams } from 'react-router-dom'
import { ApiError, collect, restSource, type RunSource } from '../api/client'
import type { Run } from '../api/model'

const api = restSource()
export function useSelection() {
  const [params] = useSearchParams()
  const { pathname } = useLocation()
  const demo = import.meta.env.DEV && params.get('demo') === '1'
  const selected = params.get('run') || ''
  function link(path = pathname, id = selected, preview = demo) {
    const query = new URLSearchParams()
    if (preview) query.set('demo', '1')
    if (id) query.set('run', id)
    return { pathname: path, search: query.toString() }
  }
  return { demo, selected, link }
}

// Keep the durable run header available if a single projection is unreadable.
// Each refresh creates a fresh join, never filling gaps with previous results.
export async function readRun(source: RunSource, id: string, signal: AbortSignal): Promise<Run> {
  const header = await source.run(id, signal)
  const unavailable: string[] = []
  async function optional<T>(name: string, read: Promise<T>) {
    try {
      return await read
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof ApiError)) throw error
      unavailable.push(name)
      return undefined
    }
  }
  const [report, agents, tasks, events, recovery, email] = await Promise.all([
    optional(
      'report',
      source.report(id, signal).catch((error) => {
        if (error instanceof ApiError && error.code === 'REPORT_NOT_READY') return null
        throw error
      }),
    ),
    optional('agents', source.agents(id, signal)),
    optional('tasks', source.tasks(id, signal)),
    optional(
      'events',
      collect(
        (cursor) => source.events(id, signal, { cursor, limit: 100 }),
        (item) => item.eventId,
      ),
    ),
    optional('recovery', source.recovery(id, signal)),
    optional('email status', source.emailStatus(id, signal)),
  ])
  return {
    ...header,
    report,
    agents: agents?.agents,
    tasks: tasks?.tasks,
    events,
    recovery,
    email,
    unavailable,
  }
}

export function useRuns(source: RunSource = api) {
  const { demo, selected } = useSelection()
  const [params, setParams] = useSearchParams()
  const mode = demo ? 'demo' : 'api'
  const latest = useQuery({
    queryKey: [mode, 'latest'],
    enabled: !selected,
    gcTime: 0,
    staleTime: 0,
    queryFn: async ({ signal }) => {
      if (import.meta.env.DEV && demo) return (await import('../demo')).history[0].workflowRunId
      try {
        return (await source.latest(signal)).workflowRunId
      } catch (error) {
        if (error instanceof ApiError && error.code === 'NO_RUNS') return null
        throw error
      }
    },
  })
  // Pin latest by logical ID in the URL, including on deep links and reloads.
  useEffect(() => {
    if (!selected && latest.data && !latest.isFetching && !latest.error) {
      const next = new URLSearchParams(params)
      next.set('run', latest.data)
      setParams(next, { replace: true })
    }
  }, [latest.data, latest.isFetching, latest.error, params, selected, setParams])
  const health = useQuery({
    queryKey: ['api', 'health'],
    enabled: !demo,
    queryFn: ({ signal }) => source.health(signal),
  })
  const history = useQuery({
    queryKey: [mode, 'history'],
    queryFn: async ({ signal }) =>
      import.meta.env.DEV && demo
        ? (await import('../demo')).history
        : collect(
            (cursor) => source.runs(signal, { cursor, limit: 100 }),
            (item) => item.workflowRunId,
          ),
  })
  const detail = useQuery({
    queryKey: [mode, 'run', selected],
    enabled: !!selected,
    queryFn: async ({ signal }) =>
      import.meta.env.DEV && demo
        ? (await import('../demo')).example(selected)
        : readRun(source, selected, signal),
    refetchInterval: ({ state }) =>
      !demo && !state.error && state.data?.endedAt === null ? 10000 : false,
    refetchIntervalInBackground: false,
  })
  const run = selected && !detail.error ? detail.data : undefined
  const error = selected ? detail.error : latest.error
  const unavailable = [...(run?.unavailable ?? [])]
  if (history.error) unavailable.push('history')
  if (!demo && health.error) unavailable.push('API health')
  return {
    id: selected,
    history: history.error ? undefined : history.data,
    run,
    error,
    unavailable,
    checkedAt: !demo && !health.error ? health.data?.checkedAt : undefined,
    updatedAt: detail.dataUpdatedAt,
    loading: selected ? detail.isPending : latest.isPending || (!error && !!latest.data),
    refreshing:
      history.isFetching || detail.isFetching || latest.isFetching || (!demo && health.isFetching),
    refresh() {
      void history.refetch()
      if (!demo) void health.refetch()
      if (selected) void detail.refetch()
      else void latest.refetch()
    },
  }
}
