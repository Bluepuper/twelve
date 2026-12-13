// Only Playwright can load these files. The app server never serves test data.
import { fileURLToPath } from 'node:url'
import { createReplay } from '../fixtures/history.mjs'

const assets = new Set([
  'fixture.html', 'fixture.css', 'fixture.js', 'audit.js',
  'bench.html', 'bench.css', 'bench-page.js', '../fixtures/minutes.mjs', '../fixtures/history.mjs',
].map(file => new URL(file, 'https://localhost/tests/acceptance/').pathname))

export async function installFixtures(page) {
  await page.route('**/tests/**', async route => {
    const { pathname } = new URL(route.request().url())
    if (!assets.has(pathname)) return route.abort()
    const path = fileURLToPath(new URL('../..' + pathname, import.meta.url))
    // Use the app's response headers, including its actual script and frame policies.
    const response = await route.fetch()
    return route.fulfill({ response, status: 200, path })
  })
}

// The performance and disposal probes exercise the regular quote adapter.
// Each browser socket gets independent history and is released on close.
export async function installStream(page, fromMs) {
  await page.routeWebSocket('**/test-stream/*', socket => {
    const symbol = new URL(socket.url()).pathname.split('/').at(-1)
    const input = createReplay({ symbol, fromMs })
    const send = (type, data) => socket.send(JSON.stringify({ type, data }))
    send('snapshot', input.snapshot())
    const timer = setInterval(() => {
      send('event', input.advance())
      socket.send(JSON.stringify({ type: 'heartbeat', ...input.cursor() }))
    }, 1000)
    socket.onClose(() => {
      clearInterval(timer)
      return socket.close()
    })
  })
}
