import { defineConfig } from '@playwright/test'

const port = process.env.DASHBOARD_TEST_PORT ?? '5173'
if (port !== '5173' && port !== '5174') throw new Error('Expected development port 5173 or 5174')
const baseURL = `http://localhost:${port}`

export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  timeout: 60000,
  use: {
    baseURL,
    channel: process.platform === 'win32' ? 'chrome' : undefined,
    reducedMotion: 'reduce',
  },
  webServer: { command: `npm run dev -- --port ${port}`, url: baseURL, reuseExistingServer: true },
})
