import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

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
    server: { host: 'localhost', port: 5173, strictPort: true, fs: { allow: ['.'] } },
  }
})
