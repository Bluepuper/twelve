import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { startServer } from '../../server/server.mjs'
import { createStream } from '../../server/twelve.mjs'
import { checkStream } from '../live.mjs'

const apiKey = 'test-header-only-example'
const timeout = 10_000

async function local(t, options) {
  const server = await startServer({ port: 0, ...options })
  t.after(() => server.close())
  return server.origin
}

function firstMessage(origin, path = '/twelve', headers = { Origin: origin }) {
  return new Promise(resolve => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + path, { headers })
    socket.onerror = () => resolve('rejected')
    socket.onmessage = ({ data }) => {
      socket.close()
      resolve(JSON.parse(data))
    }
  })
}

test('native Node WebSocket sends the provider header, never a URL credential', { timeout }, async t => {
  // Substitute an ephemeral loopback endpoint. The production URL and
  // options still cross the real socket factory boundary.
  const server = createServer()
  const received = Promise.withResolvers()
  server.on('upgrade', (req, socket) => {
    received.resolve({ header: req.headers['x-td-apikey'], target: req.url })
    socket.destroy()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  let endpoint
  const stream = createStream(apiKey, (url, options) => {
    endpoint = url
    return new WebSocket('ws://127.0.0.1:' + server.address().port + new URL(url).pathname, options)
  })
  t.after(() => stream.close())
  const failed = Promise.withResolvers()
  stream.add({ send: failed.resolve, close() {} })
  assert.equal(endpoint, 'wss://ws.twelvedata.com/v1/quotes/price')
  assert.deepEqual(await received.promise, { header: apiKey, target: '/v1/quotes/price' })
  assert.deepEqual(await failed.promise, { type: 'error', code: 'provider' })
})

test('programmatic startup ignores local configuration and refuses subscriptions without a key', { timeout }, async t => {
  const origin = await local(t)
  assert.deepEqual(await (await fetch(origin + '/config')).json(), { twelveData: false })
  assert.deepEqual(await firstMessage(origin), { type: 'error', code: 'unconfigured' })
})

test('unconfigured mode never uses an injected provider transport', { timeout }, async t => {
  let attempts = 0
  const origin = await local(t, {
    openSocket() { attempts++ },
    async fetchHistory() { attempts++ },
  })
  assert.equal((await fetch(origin + '/demo/')).status, 200)
  assert.equal((await fetch(origin + '/twelve?before=60000', {
    headers: { 'X-Chart-History': '1' },
  })).status, 503)
  assert.deepEqual(await firstMessage(origin), { type: 'error', code: 'unconfigured' })
  assert.equal(attempts, 0)
})

test('the app server exposes no session controls, test files or alternate feed', { timeout }, async t => {
  const origin = await local(t)
  assert.equal(await firstMessage(origin, '/feed/viewer?symbol=DEMO&create=1'), 'rejected')
  for (const action of ['drop', 'revise', 'end']) {
    const response = await fetch(origin + '/control/viewer/' + action, { method: 'POST' })
    assert.equal(response.status, 405)
  }
  for (const path of ['/fixtures/minutes.mjs', '/tests/fixtures/minutes.mjs',
    '/tests/acceptance/fixture.html', '/tests/acceptance/fixture.js', '/qa/fixture.html', '/demo/host.js']) {
    assert.equal((await fetch(origin + path)).status, 404, path)
  }
})

test('obsolete command-line arguments cannot silently open the live server', () => {
  const script = fileURLToPath(new URL('../../server/server.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, '--replay'], {
    encoding: 'utf8', env: { PORT: '0', TWELVE_DATA_API_KEY: '' }, timeout: 5000,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Usage: node server\/server\.mjs/)
})

test('only an accepted live viewer starts history and the next viewer receives it from cache',
  { timeout }, async t => {
    let requests = 0
    const startMs = Date.UTC(2025, 0, 1)
    const origin = await local(t, {
      apiKey, now: () => startMs + 60_000,
      openSocket() { return { send() {}, close() {} } },
      fetchHistory() {
        requests++
        return Response.json({ status: 'ok', meta: { symbol: 'BTC/USD', interval: '1min' },
          values: [{ datetime: '2025-01-01 00:00:00', open: 1, high: 4, low: 1, close: 3 }] })
      },
    })
    assert.equal((await fetch(origin + '/demo/')).status, 200)
    assert.equal(await firstMessage(origin, '/feed/viewer?symbol=DEMO&create=1'), 'rejected')
    assert.equal(await firstMessage(origin, '/twelve', { Origin: 'https://elsewhere.invalid' }), 'rejected')
    assert.equal(requests, 0)
    const expected = { type: 'minutes', data: { symbol: 'BTC/USD', stale: false,
      bars: [{ startMs, open: 1, high: 4, low: 1, close: 3 }] } }
    assert.deepEqual(await firstMessage(origin), expected)
    assert.deepEqual(await firstMessage(origin), expected)
    assert.equal(requests, 1)
  })

test('configuration is a boolean, static secrets are inaccessible, only same-origin viewers can connect',
  { timeout }, async t => {
    let attempts = 0
    const origin = await local(t, {
      apiKey, openSocket() { attempts++; throw new Error(apiKey) },
    })
    const config = await fetch(origin + '/config')
    assert.equal(config.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await config.json(), { twelveData: true })
    for (const path of ['/.env.local', '/server/credentials.mjs', '/scripts/configure-key.mjs',
      '/tests/live.mjs', '/server/twelve.mjs', '/demo/../.env.local']) {
      assert.equal((await fetch(origin + path)).status, 404)
    }
    assert.equal((await fetch(origin + '/config', { headers: { Origin: 'https://elsewhere.invalid' } })).status, 403)
    assert.equal(await firstMessage(origin, '/twelve', {}), 'rejected')
    assert.equal(await firstMessage(origin, '/twelve', { Origin: 'https://elsewhere.invalid' }), 'rejected')
    assert.equal(await firstMessage(origin, '/twelve?symbol=AAPL'), 'rejected')
    assert.equal(attempts, 0)
    assert.deepEqual(await firstMessage(origin), { type: 'error', code: 'provider' })
    assert.equal(attempts, 1)
  })

test('exercise the live smoke checker on a real loopback relay with a deterministic upstream', { timeout }, async t => {
  let connections = 0
  let closed = 0
  let subscription
  const origin = await local(t, {
    apiKey,
    openSocket() {
      connections++
      const socket = {
        close() { closed++ },
        send(text) {
          subscription = JSON.parse(text)
          const emit = message => this.onmessage({ data: JSON.stringify(message) })
          emit({ event: 'subscribe-status', status: 'ok', success: [{ symbol: 'BTC/USD' }] })
          for (const [offset, price] of [[0, 73_000], [0, 73_001.123], [2, 73_002], [4, 73_003]]) {
            emit({ event: 'price', symbol: 'BTC/USD', timestamp: 1_710_000_000 + offset, price })
          }
        },
      }
      queueMicrotask(() => socket.onopen())
      return socket
    },
  })
  const counts = {}
  assert.equal(await checkStream(origin, counts), 'ok')
  assert.deepEqual(counts, { messages: 4, timestamps: 3, changesWithinTimestamp: 1 })
  assert.deepEqual(subscription, { action: 'subscribe', params: { symbols: 'BTC/USD' } })
  assert.equal(connections, 1)
  t.after(() => assert.equal(closed, 1))
})
