import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { ApiError, collect, restSource } from '../api/client'
import { metrics, stageStats } from '../data/metrics'
import { readRun } from '../data/useRuns'
import { example } from '../demo'
import { current, fixtureSource } from './contractFixture'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())
const url = 'http://localhost:3001/api'
const api = restSource(url)
const signal = new AbortController().signal
const id = current.workflowRunId
const fixture = fixtureSource()
describe('synthetic reporting contract', () => {
  it('reads all ten GET projections with no credentials and joins only matching run evidence', async () => {
    const paths = new Set<string>()
    const responses: Record<string, unknown> = {
      '/health': await fixture.health(signal),
      '/runs': await fixture.runs(signal),
      '/runs/latest': current,
      [`/runs/${id}`]: current,
      [`/runs/${id}/tasks`]: await fixture.tasks(id, signal),
      [`/runs/${id}/agents`]: await fixture.agents(id, signal),
      [`/runs/${id}/report`]: await fixture.report(id, signal),
      [`/runs/${id}/events`]: await fixture.events(id, signal),
      [`/runs/${id}/recovery`]: await fixture.recovery(id, signal),
      [`/runs/${id}/email-status`]: { ...(await fixture.emailStatus(id, signal)), host: 'private' },
    }
    server.use(
      ...Object.entries(responses).map(([path, value]) =>
        http.get(url + path, ({ request }) => {
          expect(request.credentials).toBe('omit')
          expect(request.body).toBeNull()
          paths.add(path)
          return HttpResponse.json(value as object)
        }),
      ),
    )
    expect(await api.health(signal)).toEqual(responses['/health'])
    expect(await api.runs(signal)).toEqual(responses['/runs'])
    expect(await api.latest(signal)).toEqual(current)
    expect(await readRun(api, id, signal)).toEqual({ ...example(id), unavailable: [] })
    expect(paths.size).toBe(10)
  })
  it('addresses the literal latest ID and passes page anchors unchanged', async () => {
    const event = (await fixture.events(id, signal)).items[0]
    server.use(
      http.get(`${url}/runs/~latest`, () => HttpResponse.json({ ...current, workflowRunId: 'latest' })),
      http.get(`${url}/runs/~latest/events`, ({ request }) => {
        expect(request.url).toBe(`${url}/runs/~latest/events?limit=1&cursor=${event.eventId}`)
        return HttpResponse.json({ workflowRunId: 'latest', items: [], nextCursor: null })
      }),
      http.get(`${url}/runs`, ({ request }) => {
        expect(request.url).toBe(`${url}/runs?cursor=latest`)
        return HttpResponse.json({ items: [], nextCursor: null })
      }),
    )
    expect((await api.run('latest', signal)).workflowRunId).toBe('latest')
    expect((await api.events('latest', signal, { limit: 1, cursor: event.eventId })).items).toEqual([])
    expect((await api.runs(signal, { cursor: 'latest' })).nextCursor).toBeNull()
  })
  it.each(['A', '_run', 'con', 'lpt2', '../bad', 'a%2Fb', '~latest', 'a'.repeat(81)])(
    'rejects invalid identifier %s',
    async (value) => {
      await expect(api.run(value, signal)).rejects.toMatchObject({ code: 'INVALID_RUN_ID' })
    },
  )
  it('rejects bad limits and collection-specific cursors', () => {
    for (const limit of [0, 1.2, 101]) expect(() => api.runs(signal, { limit })).toThrow('INVALID_QUERY')
    expect(() => api.events(id, signal, { cursor: id })).toThrow('INVALID_QUERY')
  })
  it('restarts stale page traversal and reconciles repeated ids in recorded order', async () => {
    const read = vi
      .fn<(cursor?: string) => Promise<{ items: string[]; nextCursor: string | null }>>()
      .mockResolvedValueOnce({ items: ['discard'], nextCursor: 'discard' })
      .mockRejectedValueOnce(new ApiError('STALE_CURSOR'))
      .mockResolvedValueOnce({ items: ['b'], nextCursor: 'b' })
      .mockResolvedValueOnce({ items: ['b', 'a'], nextCursor: null })
    expect(await collect(read, (item) => item)).toEqual(['b', 'a'])
    expect(read.mock.calls.flat()).toEqual([undefined, 'discard', undefined, 'b'])
  })
  it.each([
    [404, 'NO_RUNS'],
    [409, 'REPORT_NOT_READY'],
    [503, 'DATA_UNAVAILABLE'],
  ])('branches on HTTP %s error codes, not diagnostics', async (status, code) => {
    server.use(
      http.get(`${url}/runs/*`, () =>
        HttpResponse.json({ error: { code, message: 'ignored' } }, { status }),
      ),
    )
    await expect(status === 409 ? api.report(id, signal) : api.latest(signal)).rejects.toMatchObject({
      code,
      message: code,
    })
  })
  it.each([
    { ...current, workflowRunId: 'wrong' },
    { ...current, totals: undefined },
    { ...current, startedAt: 'malformed' },
  ])('rejects inconsistent or incomplete wire data', async (body) => {
    server.use(http.get(`${url}/runs/${id}`, () => HttpResponse.json(body)))
    await expect(api.run(id, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  })
  it('treats a disconnected proxy as unavailable without exposing its response', async () => {
    server.use(
      http.get(`${url}/health`, () => HttpResponse.text('internal diagnostic', { status: 500 })),
    )
    await expect(api.health(signal)).rejects.toMatchObject({ code: 'OFFLINE' })
  })
  it('withholds private paths, unrecognized objectives and extra fields', async () => {
    const task = (await fixture.tasks(id, signal)).tasks[0]
    server.use(
      http.get(`${url}/runs/${id}/tasks`, () =>
        HttpResponse.json({
          workflowRunId: id,
          tasks: [
            {
              ...task,
              issue: { ...task.issue, filePath: 'C:\\private\\workspace.ts' },
              objective: 'private diagnostic',
              artifact: 'private',
            },
          ],
        }),
      ),
    )
    const { tasks } = await api.tasks(id, signal)
    expect(tasks[0].issue.filePath).toBeNull()
    expect(tasks[0].objective).toBeNull()
    expect(tasks[0]).not.toHaveProperty('artifact')
  })
  it('keeps unavailable digest attempts distinct from a recorded zero', async () => {
    for (const digest of [
      { status: 'not_found', attempts: null, updatedAt: null },
      { status: 'uncertain', attempts: null, updatedAt: null },
      { status: 'in_progress', attempts: 0, updatedAt: current.startedAt },
    ]) {
      server.use(
        http.get(`${url}/runs/${id}/email-status`, () =>
          HttpResponse.json({ workflowRunId: id, delivery: 'uncertain', digest }),
        ),
      )
      expect((await api.emailStatus(id, signal)).digest).toEqual(digest)
    }
  })
})
describe('workflow semantics', () => {
  it('does not count verification checks or proposals as verified work', () => {
    const run = example(id)
    expect(metrics(run)).toMatchObject({
      findings: 8,
      tasks: 6,
      proposed: 5,
      verified: 4,
      failed: 1,
      unresolved: 2,
      retries: 1,
      recovered: 1,
      resumes: 1,
    })
    expect(metrics({ ...run, totals: null, report: null })).toMatchObject({
      verified: undefined,
      findings: undefined,
      unresolved: undefined,
    })
    expect(stageStats(run).find((a) => a.stage === 'verify')).toMatchObject({
      status: 'failed',
      events: 12,
    })
  })
  it('does not report a missing repair result as a measured zero', () => {
    const run = example(id)
    expect(
      metrics({ ...run, tasks: run.tasks?.filter((t) => t.repairStatus === null) }).proposed,
    ).toBeUndefined()
    expect(
      metrics({ ...run, tasks: run.tasks?.map((t) => ({ ...t, repairStatus: 'failed' })) }).proposed,
    ).toBe(0)
  })
  it('does not present checkpoint timing as completed duration', () => {
    const run = example(id)
    expect(metrics({ ...run, endedAt: null })).toMatchObject({ checkpointOnly: true, elapsed: '7m 51s' })
  })
})
