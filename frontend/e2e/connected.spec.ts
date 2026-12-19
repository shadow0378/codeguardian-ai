import { expect, test } from '@playwright/test'
import { healthSchema, runsSchema, runSchema, errorSchema } from '../src/api/model'

// Opt-in, read-only checks. No route interceptions, workflow creation, or email writes.
if (process.env.DASHBOARD_CONNECTED === '1') {
  test('connected reporting server: reads history and latest, pins available evidence', async ({
    page,
    baseURL,
  }) => {
    const alternate = new URL(baseURL!).port === '5174'
    const response = async (path: string) => {
      // StrictMode can cancel the first fetch after headers arrive. Only inspect
      // completed browser requests, never a cancelled response or a replacement GET.
      const request = await page.waitForEvent('requestfinished', (candidate) => {
        const url = new URL(candidate.url())
        return (
          url.pathname === `/api/${path}` &&
          (!alternate || url.origin === baseURL) &&
          candidate.method() === 'GET'
        )
      })
      const result = await request.response()
      if (!result) throw new Error(`Missing response for ${path}`)
      return result
    }
    const pending = Promise.all([response('health'), response('runs'), response('runs/latest')])
    await page.goto('/')
    const [health, history, latest] = await pending
    expect(health.status()).toBe(200)
    expect(healthSchema.safeParse(await health.json()).success).toBe(true)
    expect(history.status()).toBe(200)
    const list = runsSchema.parse(await history.json())
    if (!list.items.length) {
      expect(latest.status()).toBe(404)
      expect(errorSchema.parse(await latest.json()).error.code).toBe('NO_RUNS')
      await expect(page.getByText('No workflow runs yet')).toBeVisible()
      await expect(page.getByText(/Reporting API connected/)).toBeVisible()
      await expect(page.getByRole('link', { name: /Exit demo/ })).toHaveCount(0)
      // History is empty. Exercise the real missing-run branch without seeding storage.
      const api = new URL(health.url()).origin + '/api'
      for (const suffix of [
        '',
        '/agents',
        '/tasks',
        '/events',
        '/recovery',
        '/report',
        '/email-status',
      ]) {
        const missing = await page.request.get(`${api}/runs/integration-missing${suffix}`, {
          maxRedirects: 0,
        })
        expect(missing.status(), suffix).toBe(404)
        expect(errorSchema.parse(await missing.json()).error.code, suffix).toBe('RUN_NOT_FOUND')
      }
      await page.getByRole('link', { name: 'Explore demonstration data' }).click()
      await expect(page.getByText('Verified candidates', { exact: true })).toBeVisible()
      await page.getByRole('link', { name: /Exit demo/ }).click()
      await expect(page.getByText('No workflow runs yet')).toBeVisible()
    } else {
      expect(latest.status()).toBe(200)
      const run = runSchema.parse(await latest.json())
      await expect(page.getByLabel('Historical run')).toHaveValue(run.workflowRunId)
      await expect(page.getByText(run.repository, { exact: true })).toBeVisible()
      for (const name of [
        'Agent Activity',
        'Findings',
        'Repairs',
        'Execution Timeline',
        'Recovery',
        'Morning Report',
        'Email Status',
        'Overview',
      ]) {
        await page.getByRole('navigation').getByRole('link', { name, exact: true }).click()
        await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
        await expect(page.getByLabel('Historical run')).toHaveValue(run.workflowRunId)
        await expect(page.getByRole('alert')).toHaveCount(0)
      }
    }
  })
  if (process.env.DASHBOARD_TEST_PORT === '5174') {
    test('development bridge rejects other origins and non-report paths', async ({ request }) => {
      expect(
        (await request.get('/api/health', { headers: { Origin: 'http://localhost:5173' } })).status(),
      ).toBe(404)
      expect((await request.get('/api/other')).status()).toBe(404)
    })
  }
}
