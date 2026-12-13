import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { FOCUS, TIE, SERIES, MINUTE, SECOND, correction } from '../../fixtures/minutes.mjs'
import { createReplay } from '../../server/replay.mjs'
import { startServer } from '../../server/server.mjs'
import { openFeed, replayConnection } from '../../demo/reference-feed.js'

async function start(t, options = {}) {
  const server = await startServer({ port: 0, ...options })
  t.after(() => server.close())
  return server.origin
}

function listen(t, origin, session, overrides = {}) {
  const history = Promise.withResolvers()
  const next = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let count = 0
  const dispose = openFeed(SERIES, {
    origin, session, create: true, snapshot: history.resolve, event: next.resolve,
    disconnected: () => closed.resolve(++count), ...overrides,
  })
  t.after(dispose)
  return { history: history.promise, next: next.promise, closed: closed.promise, dispose, count: () => count }
}

async function command(origin, session, action) {
  const res = await fetch(origin + '/control/' + session + '/' + action, { method: 'POST' })
  assert.equal(res.status, 204)
}

test('deterministic sessions, bounded day and duplicate revisions', () => {
  const fromMs = FOCUS + MINUTE - 86_400_000
  const replay = createReplay({ fromMs })
  const one = replay.advance()
  const two = createReplay({ fromMs }).advance()
  assert.deepEqual(one, two)
  assert.equal(one.slot.startMs, FOCUS + MINUTE)
  assert.equal(one.closedBeforeMs, one.slot.startMs + SECOND)
  const revision = replay.revise()
  assert.deepEqual(revision.slot, correction())
  replay.advance()
  assert.deepEqual(replay.revise(), revision)
  revision.slot.low = -1
  const history = replay.snapshot()
  assert.equal(history.slots.length, 86_400)
  assert.equal(history.fromMs, fromMs + SECOND * 2)
  assert.equal(history.seq, 3)
  assert.equal(history.slots.find(slot => slot.startMs === FOCUS + 6000).low, 98.90)
  assert.equal(history.slots.find(slot => slot.startMs === TIE + 12000).low, 99)
})

test('static ESM, strict CSP, local control and origin boundaries', async t => {
  const origin = await start(t)
  const root = await fetch(origin)
  assert.equal(root.url, origin + '/demo/')
  const csp = root.headers.get('content-security-policy')
  assert.match(csp, /script-src 'self'/)
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/)
  assert.match(await root.text(), /Synthetic replay/)
  const module = await fetch(origin + '/demo/main.js')
  assert.match(module.headers.get('content-type'), /^text\/javascript/)
  assert.equal((await fetch(origin + '/server/server.mjs')).status, 404)
  assert.equal((await fetch(origin + '/demo/../server/server.mjs')).status, 404)
  assert.equal((await fetch(origin + '/control/example/drop', {
    method: 'POST', headers: { Origin: 'http://elsewhere.invalid' },
  })).status, 403)
})

test('real socket sends snapshot before ticks and cancels pending opens', { timeout: 5000 }, async t => {
  const origin = await start(t, { tickMs: 40 })
  const main = listen(t, origin, 'stream')
  const history = await main.history
  const event = await main.next
  assert.equal(history.symbol, SERIES.symbol)
  assert.equal(event.seq, history.seq + 1)
  assert.equal(event.epoch, history.epoch)
  assert.equal(event.slot.startMs, history.closedBeforeMs)
  main.dispose()
  main.dispose()
  const cancelled = listen(t, origin, 'cancel', { delayMs: 15, snapshot: () => assert.fail('Late open') })
  cancelled.dispose()
  await delay(50)
  assert.equal(main.count(), 0)
  assert.equal(cancelled.count(), 0)
})

test('offline revision survives partial and full reconnect without crossing sessions', { timeout: 6000 }, async t => {
  const origin = await start(t, { tickMs: 20_000 })
  const a = listen(t, origin, 'alpha')
  const b = listen(t, origin, 'beta')
  const [one, two] = await Promise.all([a.history, b.history])
  assert.notEqual(one.epoch, two.epoch)
  assert.deepEqual(one.slots, two.slots)
  await command(origin, 'alpha', 'drop')
  assert.equal(await a.closed, 1)
  await command(origin, 'alpha', 'revise')
  const short = listen(t, origin, 'alpha', { create: false })
  const partial = await short.history
  assert.ok(partial.fromMs > FOCUS + 6000)
  assert.equal(partial.closedBeforeMs, one.closedBeforeMs)
  short.dispose()
  const full = listen(t, origin, 'alpha', { create: false })
  const restored = await full.history
  assert.equal(restored.epoch, one.epoch)
  assert.equal(restored.fromMs, one.fromMs)
  assert.equal(restored.seq, one.seq + 1)
  assert.equal(restored.slots.length, one.slots.length)
  const expected = one.slots.map(s => s.startMs === FOCUS + 6000 ? correction() : s)
  assert.deepEqual(restored.slots, expected)
  await command(origin, 'alpha', 'revise')
  const duplicate = await full.next
  assert.equal(duplicate.seq, restored.seq)
  assert.deepEqual(duplicate.slot, correction())
  b.dispose()
  assert.deepEqual(await listen(t, origin, 'beta').history, two)
  assert.equal(a.count(), 1)
})

test('heartbeat timeout drops a silent connection exactly once', { timeout: 4000 }, async t => {
  const origin = await start(t, { tickMs: 10_000 })
  const a = listen(t, origin, 'timeout', { timeoutMs: 350 })
  await a.history
  assert.equal(await a.closed, 1)
  await delay(20)
  assert.equal(a.count(), 1)
})

test('advertised sequence ahead, invalid envelopes and late callbacks fail closed once', async t => {
  let socket
  const original = globalThis.WebSocket
  t.after(() => { globalThis.WebSocket = original })
  globalThis.WebSocket = class {
    constructor() { socket = this }
    close() {}
  }
  for (const fault of [
    { type: 'heartbeat', symbol: 'DEMO', epoch: '1', seq: 2 },
    { type: 'heartbeat', symbol: 'DEMO', epoch: '2', seq: 1 },
    { type: 'snapshot', data: {} }, { type: 'unexpected' }, null,
  ]) {
    let signals = 0
    const dispose = openFeed(SERIES, {
      origin: 'http://localhost', session: 'tester', snapshot() {},
      event() { assert.fail('Late callback') }, disconnected() { signals++ },
    })
    await delay(5)
    const emit = socket.onmessage
    emit({ data: JSON.stringify({ type: 'snapshot', data: { symbol: 'DEMO', epoch: '1', seq: 1 } }) })
    emit({ data: JSON.stringify(fault) })
    emit({ data: JSON.stringify({ type: 'event', data: { seq: 2 } }) })
    dispose()
    assert.equal(signals, 1)
  }
})

test('retry backoff stops after five waits, manual retry and accepted history reset it', () => {
  const pending = []
  let exhausted = 0
  let disposals = 0
  const connection = replayConnection(SERIES, {
    session: 'retry', setSeries: () => ({ setHistory: () => true }),
    accepted() {}, rejected() {}, exhausted() { exhausted++ },
    feed(series, callbacks) {
      pending.push(callbacks)
      let active = true
      return () => { if (active) disposals++; active = false }
    },
  })
  connection.start()
  for (let i = 0; i < 6; i++) connection.resync()
  assert.equal(pending.length, 6)
  assert.equal(exhausted, 1)
  assert.equal(disposals, 6)
  assert.equal(pending[0].delayMs, 0)
  for (let i = 1; i <= 5; i++) {
    const base = 500 * 2 ** (i - 1)
    assert.ok(pending[i].delayMs >= base && pending[i].delayMs < base + 250)
  }
  connection.start()
  connection.resync()
  pending.at(-1).snapshot({})
  connection.resync()
  assert.ok(pending.at(-1).delayMs < 750)
  connection.pause()
  connection.resync()
  connection.destroy()
  connection.start()
  assert.equal(pending.length, 9)
  assert.equal(disposals, pending.length)
})

test('a resumed evicted session never replays default history or retries', { timeout: 5000 }, async t => {
  const origin = await start(t, { tickMs: 20_000, idleMs: 30 })
  const session = 'expired'
  const accepted = Promise.withResolvers()
  const offline = Promise.withResolvers()
  const expired = Promise.withResolvers()
  const creates = []
  let histories = 0
  let drops = 0
  const connection = replayConnection(SERIES, {
    session,
    setSeries: () => ({
      setHistory() { histories++; return true },
      disconnected() {
        drops++
        connection.resync()
        offline.resolve()
      },
    }),
    accepted: accepted.resolve,
    expired: expired.resolve,
    rejected: () => assert.fail('No second snapshot is valid'),
    exhausted: () => assert.fail('Expiry is terminal'),
    feed(series, options) {
      creates.push(options.create)
      return openFeed(series, { ...options, origin })
    },
  })
  t.after(connection.destroy)
  connection.start()
  await accepted.promise
  connection.pause()
  await command(origin, session, 'drop')
  await offline.promise
  await command(origin, session, 'revise')
  await delay(80)
  connection.start()
  await expired.promise
  connection.start()
  assert.deepEqual(creates, [true, false])
  assert.equal(histories, 1)
  assert.equal(drops, 2)
  const response = await fetch(origin + '/control/' + session + '/revise', { method: 'POST' })
  assert.equal(response.status, 404)
})
