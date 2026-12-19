import { expect, test } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { current, fixtureSource } from '../src/test/contractFixture'

for (const width of [375, 768, 1024, 1440]) {
  test(`dashboard journey at ${width}px`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/?demo=1')
    await expect(page.getByText('Demonstration data', { exact: false })).toBeVisible()
    await expect(page.getByText('Verified candidates')).toBeVisible()
    await page.getByRole('link', { name: 'Critical 1' }).click()
    await expect(page.getByLabel('Severity')).toHaveValue('critical')
    await expect(page.getByRole('article')).toHaveCount(1)
    if (width === 1440)
      expect(
        (
          await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
        ).violations.map((v) => v.id),
      ).toEqual([])
    for (const name of [
      'Agent Activity',
      'Repairs',
      'Execution Timeline',
      'Recovery',
      'Morning Report',
      'Email Status',
      'Overview',
    ]) {
      if (width <= 880) await page.getByLabel('Open navigation').click()
      await page.getByRole('navigation').getByRole('link', { name, exact: true }).click()
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
      await expect(page.getByText('binary-bandits/example-service')).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name).toBe(
        true,
      )
      if (name === 'Recovery')
        await expect(page.getByText('Host resume recorded', { exact: true })).toBeVisible()
      if (name === 'Email Status')
        await expect(page.getByText('Accepted', { exact: true })).toBeVisible()
      if (width === 1440) {
        const { violations } = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze()
        expect
          .soft(
            violations.map((v) => [v.id, v.nodes.map((node) => node.target)]),
            name,
          )
          .toEqual([])
      }
    }
    await page.getByLabel('Historical run').selectOption('demo-0613')
    await expect(page.getByText('No task-linked findings recorded')).toBeVisible()
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(page.getByLabel('Historical run')).toHaveValue('demo-0613')
    expect(errors).toEqual([])
  })
}

test('contract fixture: retry, empty history, partial report and pinned run across routes', async ({
  page,
}) => {
  const source = fixtureSource()
  const signal = new AbortController().signal
  const id = current.workflowRunId
  const endpoints: Record<string, unknown> = {
    health: await source.health(signal),
    runs: await source.runs(signal),
    [`runs/${id}`]: { ...current, totals: null, endedAt: null },
    [`runs/${id}/tasks`]: await source.tasks(id, signal),
    [`runs/${id}/agents`]: await source.agents(id, signal),
    [`runs/${id}/events`]: await source.events(id, signal),
    [`runs/${id}/recovery`]: await source.recovery(id, signal),
    [`runs/${id}/email-status`]: {
      workflowRunId: id,
      delivery: 'uncertain',
      digest: { status: 'not_found', attempts: null, updatedAt: null },
    },
  }
  let scenario = 'offline'
  let latest = 0
  const seen = new Set<string>()
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    (route) => {
      expect(route.request().method()).toBe('GET')
      const path = new URL(route.request().url()).pathname.slice(5)
      seen.add(path)
      if (path === 'runs/latest') {
        if (scenario === 'offline') return route.abort('connectionrefused')
        if (scenario === 'empty')
          return route.fulfill({
            status: 404,
            json: { error: { code: 'NO_RUNS', message: 'No runs.' } },
          })
        latest++
        return route.fulfill({ json: endpoints[`runs/${id}`] })
      }
      if (path.endsWith('/report'))
        return route.fulfill({
          status: 409,
          json: { error: { code: 'REPORT_NOT_READY', message: 'Not ready.' } },
        })
      if (path === 'runs' && scenario !== 'ready')
        return route.fulfill({ json: { items: [], nextCursor: null } })
      return route.fulfill({ json: endpoints[path] })
    },
  )
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Backend unavailable' })).toBeVisible()
  scenario = 'empty'
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByText('No workflow runs yet')).toBeVisible()
  scenario = 'ready'
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect(page.getByText('Offline workflow · Demonstration data')).toBeVisible()
  await page.getByRole('link', { name: 'Morning Report' }).click()
  await expect(page.getByText(/No report has been recorded/)).toBeVisible()
  await page.getByRole('link', { name: 'Email Status' }).click()
  await expect(page.getByText('Uncertain', { exact: true })).toBeVisible()
  await expect(page.getByText('Not found', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(new RegExp('run=' + id))
  expect(latest).toBe(1)
  expect(seen.size).toBe(10)
})

test('mobile navigation returns focus on Escape', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?demo=1')
  const menu = page.getByLabel('Open navigation')
  await menu.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toBeFocused()
})
