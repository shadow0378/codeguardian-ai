import { z } from 'zod'
import {
  agentsSchema,
  emailSchema,
  errorSchema,
  eventsSchema,
  healthSchema,
  recoverySchema,
  reportSchema,
  runId,
  runSchema,
  runsSchema,
  tasksSchema,
  type ErrorCode,
} from './model'

export class ApiError extends Error {
  constructor(readonly code: ErrorCode | 'OFFLINE' | 'INVALID_RESPONSE') {
    super(code)
  }
}

interface Page {
  limit?: number
  cursor?: string
}
function query({ limit, cursor }: Page, anchor: z.ZodType<string>) {
  const params = new URLSearchParams()
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ApiError('INVALID_QUERY')
    params.set('limit', String(limit))
  }
  if (cursor !== undefined) {
    if (!anchor.safeParse(cursor).success) throw new ApiError('INVALID_QUERY')
    params.set('cursor', cursor)
  }
  return params.size ? `?${params}` : ''
}

// 5173 is the backend's approved browser origin. Only the alternate dev port
// needs the local same-origin Vite bridge.
function apiBase() {
  if (import.meta.env.DEV && globalThis.location?.port === '5174') return '/api'
  return import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3001/api'
}
export function restSource(baseUrl: string = apiBase()) {
  const base = baseUrl.replace(/\/$/, '')
  async function get<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(12000)])
    let response: Response
    let json: unknown
    try {
      response = await fetch(base + path, {
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: requestSignal,
      })
      // A disconnected Vite upstream returns an empty 5xx, not an API error envelope.
      if (
        response.status >= 500 &&
        !response.headers.get('content-type')?.includes('application/json')
      ) {
        throw new ApiError('OFFLINE')
      }
      json = await response.json()
    } catch (error) {
      signal.throwIfAborted()
      throw new ApiError(error instanceof SyntaxError ? 'INVALID_RESPONSE' : 'OFFLINE')
    }
    if (response.status !== 200) {
      const failure = errorSchema.safeParse(json)
      throw new ApiError(failure.success ? failure.data.error.code : 'INVALID_RESPONSE')
    }
    const result = schema.safeParse(json)
    if (!result.success) throw new ApiError('INVALID_RESPONSE')
    return result.data
  }
  async function resource<T extends { workflowRunId: string }>(
    id: string,
    suffix: string,
    schema: z.ZodType<T>,
    signal: AbortSignal,
  ) {
    if (!runId.safeParse(id).success) throw new ApiError('INVALID_RUN_ID')
    const data = await get(`/runs/${id === 'latest' ? '~latest' : id}${suffix}`, schema, signal)
    if (data.workflowRunId !== id) throw new ApiError('INVALID_RESPONSE')
    return data
  }
  return {
    health: (signal: AbortSignal) => get('/health', healthSchema, signal),
    runs: (signal: AbortSignal, page: Page = {}) =>
      get('/runs' + query(page, runId), runsSchema, signal),
    latest: (signal: AbortSignal) => get('/runs/latest', runSchema, signal),
    run: (id: string, signal: AbortSignal) => resource(id, '', runSchema, signal),
    report: (id: string, signal: AbortSignal) => resource(id, '/report', reportSchema, signal),
    agents: (id: string, signal: AbortSignal) => resource(id, '/agents', agentsSchema, signal),
    tasks: (id: string, signal: AbortSignal) => resource(id, '/tasks', tasksSchema, signal),
    events: (id: string, signal: AbortSignal, page: Page = {}) =>
      resource(id, '/events' + query(page, z.uuid()), eventsSchema, signal),
    recovery: (id: string, signal: AbortSignal) => resource(id, '/recovery', recoverySchema, signal),
    emailStatus: (id: string, signal: AbortSignal) => resource(id, '/email-status', emailSchema, signal),
  }
}
export type RunSource = ReturnType<typeof restSource>

// Pages are individually current, not one frozen snapshot. Discard a stale
// traversal and retry from the beginning once. Preserve insertion order on ties.
export async function collect<T>(
  read: (cursor?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
  key: (item: T) => string,
): Promise<T[]> {
  async function traverse() {
    const items = new Map<string, T>()
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await read(cursor)
      for (const item of page.items) items.set(key(item), item)
      cursor = page.nextCursor ?? undefined
      if (cursor && seen.has(cursor)) throw new ApiError('INVALID_RESPONSE')
      if (cursor) seen.add(cursor)
    } while (cursor)
    return [...items.values()]
  }
  try {
    return await traverse()
  } catch (error) {
    if (error instanceof ApiError && error.code === 'STALE_CURSOR') return traverse()
    throw error
  }
}
