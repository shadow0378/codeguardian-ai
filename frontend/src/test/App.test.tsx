// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { App } from '../App'
import { ApiError, type RunSource } from '../api/client'
import { current, older, fixtureSource } from './contractFixture'

beforeEach(() => vi.stubGlobal('scrollTo', vi.fn()))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
function mount(source: Partial<RunSource>, path = '/') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={client}>
        <App source={{ ...fixtureSource(), ...source }} />
      </QueryClientProvider>
    </MemoryRouter>,
  )
  return userEvent.setup()
}
it('distinguishes empty history from an unavailable backend', async () => {
  mount({
    latest: async () => {
      throw new ApiError('NO_RUNS')
    },
    runs: async () => ({ items: [], nextCursor: null }),
  })
  expect(await screen.findByText('No workflow runs yet')).toBeVisible()
})
it('never falls back to synthetic data and supports retry', async () => {
  const latest = vi
    .fn<RunSource['latest']>()
    .mockRejectedValueOnce(new ApiError('OFFLINE'))
    .mockResolvedValue(current)
  const user = mount({ latest })
  expect(await screen.findByRole('heading', { name: 'Backend unavailable' })).toBeVisible()
  expect(screen.queryByText(current.repository)).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText(current.repository)).toBeVisible()
})
it('does not reuse stale views after DATA_UNAVAILABLE', async () => {
  const run = vi
    .fn<RunSource['run']>()
    .mockResolvedValueOnce(current)
    .mockRejectedValue(new ApiError('DATA_UNAVAILABLE'))
  const user = mount({ run })
  expect(await screen.findByText(current.repository)).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByRole('heading', { name: 'Run data unavailable' })).toBeVisible()
  expect(screen.queryByText(current.repository)).not.toBeInTheDocument()
})
it('cancels the pending request on historical selection', async () => {
  let pending: AbortSignal | undefined
  const user = mount({
    run: async (id, signal) => {
      if (id === current.workflowRunId) {
        pending = signal
        return new Promise(() => {})
      }
      return { ...older, repository: 'older snapshot' }
    },
  })
  expect(screen.getByRole('status')).toBeVisible()
  await waitFor(() => expect(pending).toBeDefined())
  await user.selectOptions(screen.getByLabelText('Historical run'), older.workflowRunId)
  expect(await screen.findByText('older snapshot')).toBeVisible()
  expect(pending?.aborted).toBe(true)
})
it('pins latest across tabs and keeps the report-not-ready case isolated', async () => {
  const latest = vi.fn<RunSource['latest']>().mockResolvedValue(current)
  const user = mount(
    {
      latest,
      report: async () => {
        throw new ApiError('REPORT_NOT_READY')
      },
    },
    '/report',
  )
  expect(await screen.findByText(/No report has been recorded/)).toBeVisible()
  await user.click(screen.getByRole('link', { name: 'Recovery' }))
  expect(await screen.findByText(/Interruption time and cause are not reported/)).toBeVisible()
  expect(screen.getByLabelText('Historical run')).toHaveValue(current.workflowRunId)
  expect(latest).toHaveBeenCalledTimes(1)
})
it('keeps incomplete workflow resources visible without claiming verified repairs', async () => {
  mount(
    {
      report: async () => {
        throw new ApiError('REPORT_NOT_READY')
      },
      run: async () => ({ ...current, endedAt: null, totals: null }),
      agents: async () => {
        throw new ApiError('DATA_UNAVAILABLE')
      },
    },
    '/repairs',
  )
  expect(await screen.findByText('Unavailable: agents')).toBeVisible()
  expect(screen.getAllByText('Proposed')).toHaveLength(5)
  expect(screen.queryByText('Verified')).not.toBeInTheDocument()
  expect(screen.getAllByText('Not reported')).toHaveLength(3)
})
it('distinguishes a live workflow from both offline and preview data', async () => {
  mount({ run: async () => ({ ...current, mode: 'live' }) })
  expect(await screen.findByText('Live workflow')).toBeVisible()
  expect(screen.queryByText(/Demonstration data/i)).not.toBeInTheDocument()
})
it('does not join report evidence to a different attempt', async () => {
  const report = await fixtureSource().report(current.workflowRunId, new AbortController().signal)
  mount(
    {
      report: async () => ({
        ...report,
        verified: [{ ...report.verified[0], retryCount: 2 }],
        summary: null,
        nextSteps: [null],
      }),
    },
    '/report',
  )
  expect(await screen.findByText('Summary withheld')).toBeVisible()
  expect(screen.getByText('Recommendation withheld')).toBeVisible()
  expect(screen.getByText('Objective unavailable')).toBeVisible()
})
it('shows both an uncertain receipt and an independently accepted record', async () => {
  mount(
    {
      emailStatus: async (id) => ({
        workflowRunId: id,
        delivery: 'uncertain',
        digest: { status: 'accepted', attempts: 1, updatedAt: current.startedAt },
      }),
    },
    '/email',
  )
  expect(await screen.findByText('Uncertain')).toBeVisible()
  expect(screen.getByText('Accepted')).toBeVisible()
  expect(screen.getByText(/does not confirm inbox delivery/)).toBeVisible()
})
it('polls until finalization, including a done stage with a pending email decision', async () => {
  vi.useFakeTimers()
  const run = vi
    .fn<RunSource['run']>()
    .mockResolvedValueOnce({ ...current, endedAt: null, delivery: 'pending' })
    .mockResolvedValue(current)
  mount({ run }, `/?run=${current.workflowRunId}`)
  await act(() => vi.advanceTimersByTimeAsync(11000))
  expect(run).toHaveBeenCalledTimes(2)
  await act(() => vi.advanceTimersByTimeAsync(20000))
  expect(run).toHaveBeenCalledTimes(2)
})
