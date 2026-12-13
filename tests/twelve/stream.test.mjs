import test from 'node:test'
import assert from 'node:assert/strict'
import { ChartState } from '../../dist/core/index.js'
import { QUOTES, streamConnection } from '../../demo/reference-feed.js'
import { createStream } from '../../server/twelve.mjs'

const key = 'fixture-must-never-be-forwarded'
const ok = { event: 'subscribe-status', status: 'ok', success: [{ symbol: 'BTC/USD' }], fails: [] }
const tick = (offset, price) => ({
  event: 'price', timestamp: 1_710_000_000 + offset, symbol: 'BTC/USD', price,
  day_volume: 123_456, metadata: key,
})

function peer() {
  return {
    messages: [], closed: 0,
    send(message) { this.messages.push(message) },
    close() { this.closed++ },
  }
}

function setup(t) {
  const sockets = []
  const stream = createStream(key, () => {
    const socket = {
      sent: [], closed: 0,
      send(text) { this.sent.push(JSON.parse(text)) },
      close() { this.closed++ },
      receive(message) { this.onmessage({ data: JSON.stringify(message) }) },
    }
    sockets.push(socket)
    return socket
  })
  t.after(() => stream.close())
  const a = peer()
  stream.add(a)
  sockets[0].onopen()
  return { sockets, stream, a, first: sockets[0] }
}

test('one subscription across peers, wait for explicit acknowledgement, then share the same history', t => {
  const start = 1_710_000_000_125
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const { sockets, stream, a, first } = setup(t)
  assert.deepEqual(first.sent, [{ action: 'subscribe', params: { symbols: 'BTC/USD' } }])
  first.receive(tick(0, 78_000.125))
  assert.deepEqual(a.messages, [])
  t.mock.timers.tick(1000)
  first.receive(ok)
  assert.deepEqual(a.messages, [{ type: 'quote', price: 78_000.13, timestampMs: 1_710_000_000_000, receivedMs: start }])
  first.receive(tick(1, 78_000))
  const b = peer()
  stream.add(b)
  assert.equal(sockets.length, 1)
  assert.deepEqual(b.messages, [{ ...a.messages.at(-2), cached: true }, a.messages.at(-1)])
  assert.equal(b.messages[1].type, 'snapshot')
  assert.equal(b.messages[1].data.slots[0].volume, 1)
  assert.ok(!JSON.stringify(b.messages).includes(key))
  first.receive(tick(2, 78_001))
  assert.deepEqual(a.messages.at(-1), b.messages.at(-1))
  assert.equal(a.messages.at(-1).type, 'event')
  stream.remove(a)
  assert.equal(first.closed, 0)
  stream.remove(b)
  stream.remove(b)
  assert.equal(first.closed, 1)
})

test('cached and reconnect previews keep the open provider candle and original receipt time', t => {
  const stamp = 1_710_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now: stamp + 500 })
  const { sockets, stream, a, first } = setup(t)
  first.receive(ok)
  for (const price of [100, 105, 99, 103]) {
    first.receive({ ...tick(0, price), receivedMs: 1, pending: { open: 1 } })
    t.mock.timers.tick(1000)
  }
  assert.deepEqual(a.messages.map(m => m.receivedMs), [500, 1500, 2500, 3500].map(ms => stamp + ms))
  assert.ok(a.messages.every(m => m.type === 'quote' && !('pending' in m) && m.timestampMs === stamp))
  const warm = peer()
  stream.add(warm)
  const pending = { startMs: stamp, open: 100, high: 105, low: 99, close: 103, volume: 4 }
  assert.deepEqual(warm.messages, [{ ...a.messages.at(-1), pending, cached: true }])
  stream.remove(a)
  stream.remove(warm)
  const resumed = peer()
  stream.add(resumed)
  const second = sockets.at(-1)
  second.onopen()
  second.receive(ok)
  second.receive(tick(0, 104))
  const updated = { ...pending, close: 104, volume: 5 }
  assert.deepEqual(resumed.messages, [{
    type: 'quote', timestampMs: stamp, receivedMs: stamp + 4500, price: 104, pending: updated,
  }])
  second.receive(tick(60, 106))
  const { slots } = resumed.messages.at(-1).data
  assert.deepEqual(slots[0], updated)
  assert.equal(slots.filter(s => s.missing).length, 59)
})

test('upstream failure closes all clients, reconnect preserves history and ignores stale callbacks', t => {
  const { sockets, stream, a, first } = setup(t)
  const b = peer()
  stream.add(b)
  first.receive(ok)
  first.receive(tick(0, 100))
  first.receive(tick(1, 101))
  const prior = a.messages.at(-1).data
  const lateMessage = first.onmessage
  const lateClose = first.onclose
  first.onerror(new Error(key))
  for (const client of [a, b]) {
    assert.deepEqual(client.messages.at(-1), { type: 'error', code: 'provider' })
    assert.equal(client.closed, 1)
  }
  const c = peer()
  stream.add(c)
  const second = sockets[1]
  second.onopen()
  second.receive(ok)
  lateMessage({ data: JSON.stringify(tick(2, 200)) })
  lateClose()
  assert.equal(c.closed, 0)
  assert.deepEqual(c.messages, [])
  second.receive(tick(4, 104))
  const history = c.messages.at(-1).data
  assert.equal(history.epoch, prior.epoch)
  assert.equal(history.seq, prior.seq + 1)
  assert.deepEqual(history.slots.map(slot => slot.close ?? slot.missing), [100, 101, true, true])
  stream.close()
  stream.close()
  assert.equal(second.closed, 1)
})

test('malformed data and failed subscriptions never forward errors or raw payloads', t => {
  for (const [data, code] of [
    [JSON.stringify({ ...ok, status: 'error', message: key }), 'subscription'],
    [JSON.stringify({ ...ok, success: [{ symbol: 'ETH/USD' }] }), 'subscription'],
    [JSON.stringify({ ...ok, fails: [{ reason: key }] }), 'subscription'],
    [JSON.stringify({ ...tick(0, 100), symbol: 'ETH/USD' }), 'provider'],
    [JSON.stringify({ event: 'error', message: key }), 'provider'],
    ['bad JSON ' + key, 'provider'],
    [key.repeat(1000), 'provider'],
    [null, 'provider'],
  ]) {
    const { a, first } = setup(t)
    first.onmessage({ data })
    assert.deepEqual(a.messages, [{ type: 'error', code }])
    assert.equal(first.closed, 1)
  }
  const a = peer()
  const stream = createStream(key, () => { throw new Error(key) })
  stream.add(a)
  assert.deepEqual(a.messages, [{ type: 'error', code: 'provider' }])
})

test('heartbeats do not advance the frontier or conceal a silent price source', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_710_000_100_000 })
  const { a, first } = setup(t)
  first.receive(ok)
  first.receive(tick(0, 100))
  first.receive(tick(1, 100))
  const snapshot = a.messages.at(-1).data
  t.mock.timers.tick(10_000)
  assert.deepEqual(first.sent.at(-1), { action: 'heartbeat' })
  const { symbol, seq, epoch, closedBeforeMs } = snapshot
  assert.deepEqual(a.messages.at(-1), { type: 'heartbeat', symbol, seq, epoch, closedBeforeMs })
  first.receive({ event: 'heartbeat', status: 'ok' })
  t.mock.timers.tick(20_000)
  assert.deepEqual(a.messages.at(-1), { type: 'error', code: 'timeout' })
  assert.equal(first.closed, 1)
  const before = [a.messages.length, first.sent.length]
  t.mock.timers.tick(60_000)
  assert.deepEqual([a.messages.length, first.sent.length], before)
  const silent = setup(t)
  t.mock.timers.tick(10_000)
  assert.deepEqual(silent.a.messages, [{ type: 'error', code: 'timeout' }])
})

test('minute-spaced timestamp changes close only observed seconds despite frequent quote messages', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_710_000_100_000 })
  const { a, first } = setup(t)
  first.receive(ok)
  for (let i = 0; i <= 120; i++) {
    first.receive(tick(Math.floor(i / 60) * 60, 100 + i / 100))
    if (i < 60) assert.equal(a.messages.at(-1).type, 'quote')
    t.mock.timers.tick(1000)
  }
  const snapshot = a.messages.find(m => m.type === 'snapshot').data
  assert.equal(snapshot.slots.length, 60)
  assert.equal(snapshot.slots[0].volume, 60)
  assert.equal(snapshot.slots[0].close, 100.59)
  assert.ok(snapshot.slots.slice(1).every(slot => slot.missing))
  const events = a.messages.filter(m => m.type === 'event')
  assert.equal(events.length, 1)
  assert.equal(events[0].data.closedBeforeMs, snapshot.closedBeforeMs + 60_000)
  assert.equal(events[0].data.slot.volume, 60)
  assert.equal(first.closed, 0)
})

test('a stream repeating the same timestamp forever still times out', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_710_000_100_000 })
  const { a, first } = setup(t)
  first.receive(ok)
  for (let i = 0; i < 13; i++) {
    first.receive(tick(0, 100))
    t.mock.timers.tick(10_000)
  }
  assert.deepEqual(a.messages.at(-1), { type: 'error', code: 'timeout' })
  assert.equal(first.closed, 1)
  assert.ok(!a.messages.some(m => m.type === 'snapshot'))
})

test('only a later timestamp restores a timed-out session, even across another disconnect', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_710_000_100_000 })
  const { a, first, stream, sockets } = setup(t)
  first.receive(ok)
  first.receive(tick(0, 100))
  first.receive(tick(1, 101))
  const original = a.messages.at(-1).data

  function reconnect() {
    const viewer = peer()
    stream.add(viewer)
    const socket = sockets.at(-1)
    socket.onopen()
    socket.receive(ok)
    socket.receive(tick(1, 102))
    return viewer
  }
  stream.remove(a)
  const manual = reconnect()
  assert.deepEqual(manual.messages.at(-1).data, original)
  t.mock.timers.tick(30_000)
  assert.equal(manual.messages.at(-1).code, 'timeout')
  const retry = reconnect()
  assert.deepEqual(retry.messages.map(m => m.type), ['quote'])
  stream.remove(retry)
  const waiting = reconnect()
  sockets.at(-1).receive(tick(0, 99))
  assert.deepEqual(waiting.messages.map(m => m.type), ['quote'])
  sockets.at(-1).receive(tick(3, 103))
  assert.deepEqual(waiting.messages.map(m => m.type), ['quote', 'quote', 'snapshot'])
  const restored = waiting.messages.at(-1).data
  assert.equal(restored.epoch, original.epoch)
  assert.equal(restored.closedBeforeMs, original.closedBeforeMs + 2000)
  assert.deepEqual(restored.slots.map(slot => slot.close ?? slot.missing), [99, 102, true])
})

test('a frozen accepted stream exhausts five host retries and recovers on a genuine advance', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_710_000_100_000 })
  const { a, first, stream, sockets } = setup(t)
  const chart = new ChartState({ timeframeMs: 60_000, onResync: () => connection.resync() })
  let accepted = 0
  let exhausted = 0
  const connection = streamConnection(QUOTES, {
    setSeries: series => chart.setSeries(series),
    accepted() { accepted++ },
    rejected() { assert.fail('Unexpected history rejection') },
    exhausted() { exhausted++ },
    feed(series, callbacks) {
      const viewer = {
        send({ type, data, code }) {
          if (type === 'snapshot') callbacks.snapshot(data)
          if (type === 'error') callbacks.disconnected(code)
        },
        close() {},
      }
      const timer = setTimeout(() => stream.add(viewer), callbacks.delayMs)
      return () => { clearTimeout(timer); stream.remove(viewer) }
    },
  })
  t.after(() => { connection.destroy(); chart.destroy() })
  connection.start()
  t.mock.timers.tick(1)
  stream.remove(a)
  first.receive(ok)
  first.receive(tick(0, 100))
  first.receive(tick(1, 101))
  assert.equal(accepted, 1)
  for (let attempt = 0; attempt <= 5; attempt++) {
    if (attempt) {
      t.mock.timers.tick(9000)
      sockets.at(-1).onopen()
      sockets.at(-1).receive(ok)
    }
    for (let i = 0; i < 13; i++) {
      sockets.at(-1).receive(tick(1, 102))
      t.mock.timers.tick(10_000)
    }
    assert.equal(chart.status.state, 'stale')
    assert.equal(accepted, 1)
  }
  t.mock.timers.tick(60_000)
  assert.equal(exhausted, 1)
  assert.equal(sockets.length, 6)
  connection.start()
  t.mock.timers.tick(1)
  const retry = sockets.at(-1)
  retry.onopen()
  retry.receive(ok)
  retry.receive(tick(1, 103))
  assert.equal(accepted, 1)
  retry.receive(tick(2, 104))
  assert.equal(accepted, 2)
  assert.equal(chart.lastPrice, 103)
})

test('bound rapid reconnect attempts across peers', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_710_000_100_000 })
  const { a, sockets, stream } = setup(t)
  stream.remove(a)
  for (let i = 1; i < 8; i++) {
    const viewer = peer()
    stream.add(viewer)
    stream.remove(viewer)
  }
  const extra = peer()
  stream.add(extra)
  assert.equal(sockets.length, 8)
  assert.deepEqual(extra.messages, [{ type: 'error', code: 'busy' }])
  t.mock.timers.tick(60_000)
  stream.add(peer())
  assert.equal(sockets.length, 9)
})
