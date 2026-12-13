import assert from 'node:assert/strict'
import { once, on } from 'node:events'
import test from 'node:test'
import { createHostedServer } from '../../server/hosted.mjs'

const apiKey = 'dummy-relay-key'
const timeout = 10_000

async function hosted(t, options) {
  const server = createHostedServer(options)
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve))
    await Promise.all([...sockets].map(socket => new Promise(resolve => {
      socket.once('close', resolve)
      socket.destroy()
    })))
    await closed
  })
  const host = '127.0.0.1:' + server.address().port
  // Emulate the connection after TLS termination, preserving Host and Origin.
  const origin = 'https://' + host
  return {
    url: 'http://' + host + '/api/twelve',
    origin,
    viewer(path = '/api/twelve', headers = { Origin: origin }) {
      return new WebSocket('ws://' + host + path, { headers })
    },
  }
}

async function receive(socket, count) {
  const messages = []
  for await (const [message] of on(socket, 'message')) {
    messages.push(JSON.parse(message.data))
    if (messages.length === count) return messages
  }
}

test('hosted checks expose only configuration and rejected requests cannot start a feed',
  { timeout }, async t => {
    let attempts = 0
    const site = await hosted(t, {
      apiKey, openSocket() { attempts++ }, fetchHistory() { attempts++ },
    })
    const check = await fetch(site.url)
    assert.equal(check.status, 200)
    assert.equal(check.headers.get('cache-control'), 'no-store')
    assert.equal(check.headers.get('content-type'), 'application/json')
    assert.deepEqual(await check.json(), { twelveData: true })
    const head = await fetch(site.url, { method: 'HEAD', headers: { Origin: site.origin } })
    assert.equal(head.status, 200)
    assert.equal(await head.text(), '')
    assert.equal((await fetch(site.url, { method: 'POST' })).status, 405)
    assert.equal((await fetch(site.url, { headers: { Origin: 'https://another.invalid' } })).status, 403)
    for (const path of ['/.env.local', '/server/twelve.mjs', '/api/twelve.mjs', '/feed', '/api/twelve?symbol=AAPL']) {
      assert.equal((await fetch(new URL(path, site.url))).status, 404)
    }
    const rejected = [site.viewer(undefined, {}), site.viewer('/twelve'),
      site.viewer('/api/twelve?symbol=AAPL'), site.viewer(undefined, { Origin: 'https://another.invalid' }),
      site.viewer(undefined, { Origin: site.origin.replace('https:', 'http:') })]
    await Promise.all(rejected.map(socket => once(socket, 'error')))
    assert.equal(attempts, 0)
  })

test('missing or invalid hosted credentials never use a provider or a fallback',
  { timeout }, async t => {
    for (const key of [undefined, '', 'invalid\ncredential']) {
      let attempts = 0
      const site = await hosted(t, {
        apiKey: key, openSocket() { attempts++ }, fetchHistory() { attempts++ },
      })
      assert.deepEqual(await (await fetch(site.url)).json(), { twelveData: false })
      assert.deepEqual(await receive(site.viewer(), 1), [{ type: 'error', code: 'unconfigured' }])
      assert.equal(attempts, 0)
    }
  })

test('hosted viewers share one live BTC/USD stream and history until the final disconnect',
  { timeout }, async t => {
    const startMs = Date.UTC(2025, 0, 1)
    const requests = []
    const subscriptions = []
    const stopped = Promise.withResolvers()
    let closes = 0
    const site = await hosted(t, {
      apiKey, now: () => startMs + 60_000,
      openSocket(url, options) {
        requests.push({ url, headers: options.headers })
        const upstream = {
          close() { closes++; stopped.resolve() },
          send(data) {
            subscriptions.push(JSON.parse(data))
            const push = value => this.onmessage({ data: JSON.stringify(value) })
            push({ event: 'subscribe-status', status: 'ok', success: [{ symbol: 'BTC/USD' }] })
            for (const i of [0, 1, 2]) push({ event: 'price', symbol: 'BTC/USD', price: 80_000 + i,
              timestamp: startMs / 1000 + 60 + i, metadata: apiKey })
          },
        }
        queueMicrotask(() => upstream.onopen())
        return upstream
      },
      fetchHistory(url, options) {
        requests.push({ url, headers: options.headers, redirect: options.redirect })
        return Response.json({ status: 'ok', meta: { symbol: 'BTC/USD', interval: '1min' },
          values: [{ datetime: '2025-01-01 00:00:00', open: 1, high: 4, low: 1, close: 3 }] })
      },
    })
    const first = site.viewer()
    const messages = await receive(first, 6)
    assert.equal(JSON.stringify(messages).includes(apiKey), false)
    assert.deepEqual(messages.filter(m => m.type === 'quote').map(m => m.price), [80_000, 80_001, 80_002])
    const minute = messages.find(m => m.type === 'minutes')
    assert.deepEqual(minute.data.bars, [{ startMs, open: 1, high: 4, low: 1, close: 3 }])
    const snapshot = messages.find(m => m.type === 'snapshot').data
    const event = messages.find(m => m.type === 'event').data
    assert.equal(snapshot.epoch, event.epoch)
    assert.equal(event.seq, snapshot.seq + 1)
    const second = site.viewer()
    const shared = await receive(second, 3)
    assert.deepEqual(shared.find(m => m.type === 'minutes'), minute)
    assert.equal(shared.find(m => m.type === 'snapshot').data.seq, event.seq)
    assert.deepEqual(subscriptions, [{ action: 'subscribe', params: { symbols: 'BTC/USD' } }])
    assert.equal(requests.length, 2)
    assert.ok(requests.every(({ url }) => !url.includes(apiKey)))
    assert.deepEqual(requests.find(r => r.url.startsWith('wss:')), {
      url: 'wss://ws.twelvedata.com/v1/quotes/price', headers: { 'X-TD-APIKEY': apiKey },
    })
    const history = requests.find(r => r.url.startsWith('https://api.twelvedata.com/time_series?'))
    assert.deepEqual(history.headers, { Authorization: 'apikey ' + apiKey })
    assert.equal(history.redirect, 'error')
    first.close()
    await once(first, 'close')
    assert.equal(closes, 0)
    second.close()
    await stopped.promise
    assert.equal(closes, 1)
  })

test('hosted provider errors never echo upstream details to the viewer', { timeout }, async t => {
  const fail = () => { throw new Error(apiKey) }
  const site = await hosted(t, { apiKey, openSocket: fail, fetchHistory: fail })
  assert.deepEqual(await receive(site.viewer(), 3), [
    { type: 'stream-down', code: 'provider' },
    { type: 'history-error', code: 'provider' },
    { type: 'error', code: 'provider' },
  ])
})

test('a healthy connection closes for reconnect before the function times out', { timeout }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const stopped = Promise.withResolvers()
  const upstream = { send() {}, close: stopped.resolve }
  const site = await hosted(t, { apiKey, openSocket: () => upstream })
  const viewer = site.viewer()
  await once(viewer, 'open')
  const closed = once(viewer, 'close')
  upstream.onopen()
  const push = value => upstream.onmessage({ data: JSON.stringify(value) })
  push({ event: 'subscribe-status', status: 'ok', success: [{ symbol: 'BTC/USD' }] })
  for (let seconds = 0; seconds < 290; seconds += 10) {
    push({ event: 'price', symbol: 'BTC/USD', timestamp: 1_710_000_000 + seconds, price: 80_000 })
    t.mock.timers.tick(10_000)
  }
  const [event] = await closed
  assert.equal(event.code, 1012)
  await stopped.promise
})
