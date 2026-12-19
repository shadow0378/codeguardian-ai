import { defineConfig, loadEnv, type ProxyOptions } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const reportingPath =
  /^\/api\/(?:health|runs(?:\/(?:~latest|[a-z0-9][a-z0-9_-]{0,79})(?:\/(?:agents|tasks|events|recovery|report|email-status))?)?)$/

function reportingProxy(target: string): ProxyOptions {
  return {
    target,
    changeOrigin: true,
    bypass(req) {
      // A same-origin browser GET normally has no Origin header. Reject foreign
      // callers before making a separate credential-free loopback request.
      const { host, origin, 'sec-fetch-site': site } = req.headers
      if (
        req.method !== 'GET' ||
        host !== 'localhost:5174' ||
        (origin !== undefined && origin !== `http://${host}`) ||
        (site && site !== 'same-origin' && site !== 'none') ||
        !reportingPath.test((req.url ?? '').split('?')[0])
      )
        return false
      req.headers = { host, accept: 'application/json' }
    },
  }
}

export default defineConfig(({ mode }) => {
  // Only this public, credential-free loopback address enters the browser bundle.
  const { VITE_API_BASE_URL = 'http://localhost:3001/api' } = loadEnv(
    mode,
    process.cwd(),
    'VITE_API_BASE_URL',
  )
  if (
    !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/api)?\/?$/.test(VITE_API_BASE_URL)
  ) {
    throw new Error('VITE_API_BASE_URL must be a loopback origin, optionally followed by /api')
  }
  const base = new URL(VITE_API_BASE_URL).origin + '/api'
  return {
    define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify(base) },
    envPrefix: [],
    envDir: false,
    plugins: [react(), tailwindcss()],
    server: {
      host: 'localhost',
      port: 5173,
      strictPort: true,
      fs: { allow: ['.'] },
      cors: false,
      proxy: { '/api/': reportingProxy(new URL(base).origin) },
    },
  }
})
