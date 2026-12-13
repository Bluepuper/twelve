import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createStream } from '../../server/twelve.mjs'

const key = 'rest-header-only-fixture'
const symbol = 'BTC/USD'
const minute = 60_000
const at = Date.UTC(2025, 0, 10, 12)

function row(startMs, extra) {
  return { datetime: new Date(startMs).toISOString().slice(0, 19).replace('T', ' '),
    open: '101.005', high: '105.10', low: '99', close: '102.01', ...extra }
}

function response(values, extra) {
  return Response.json({ status: 'ok', meta: { symbol, interval: '1min', exchange_timezone: 'Pacific/Honolulu' },
    values, ...extra })
}

function harness(t, options) {
  const sockets = []
  const calls = []
  let time = at
  const stream = createStream(key, () => {
    const socket = {
      sent: [], closed: false,
      send(text) { this.sent.push(JSON.parse(text)) },
      close() { this.closed = true },
      accept() {
        this.onopen()
        this.receive({ event: 'subscribe-status', status: 'ok', success: [{ symbol }] })
      },
      quote(startMs, price) { this.receive({ event: 'price', symbol, timestamp: startMs / 1000, price }) },
      receive(data) { this.onmessage({ data: JSON.stringify(data) }) },
    }
    sockets.push(socket)
    return socket
  }, {
    now: () => time,
    fetchHistory(url, options) {
      const pending = Promise.withResolvers()
      calls.push({ url, options, ...pending })
      return pending.promise
    },
    ...options,
  })
  t.after(() => stream.close())

  function join() {
    const viewer = { messages: [], closed: false,
      send(message) { this.messages.push(message) }, close() { this.closed = true } }
    stream.add(viewer)
    return viewer
  }
  return { sockets, calls, stream, join, setTime(value) { time = value } }
}

test('one cold request and subscription for two viewers, with immediate and compact warm results', async t => {
  const { calls, sockets, stream, join } = harness(t)
  const a = join()
  const b = join()
  assert.equal(calls.length, 1)
  assert.equal(sockets.length, 1)
  const target = new URL(calls[0].url)
  assert.equal(target.origin + target.pathname, 'https://api.twelvedata.com/time_series')
  assert.deepEqual(Object.fromEntries(target.searchParams),
    { symbol, interval: '1min', timezone: 'UTC', outputsize: '1441' })
  const { method, headers, redirect } = calls[0].options
  assert.deepEqual({ method, headers, redirect }, { method: 'GET', headers: { Authorization: 'apikey ' + key }, redirect: 'error' })
  const input = [row(at), row(at - minute, { volume: 90, extra: key }), row(at - 3 * minute),
    row(at - minute), row(at + minute), row(at - 1441 * minute), row(at - 1440 * minute)]
  calls[0].resolve(response(input))
  await setImmediate()
  const expected = { type: 'minutes', data: { symbol, stale: false, bars: [at - 1440 * minute,
    at - 3 * minute, at - minute].map(startMs => ({ startMs, open: 101.01, high: 105.1, low: 99, close: 102.01 })) } }
  assert.deepEqual(a.messages, [expected])
  assert.deepEqual(b.messages, [expected])

  const first = sockets[0]
  first.accept()
  assert.deepEqual(first.sent, [{ action: 'subscribe', params: { symbols: symbol } }])
  first.quote(at, 103)
  first.quote(at, 104)
  assert.deepEqual(a.messages.map(message => message.type), ['minutes', 'quote', 'quote'])
  first.quote(at + minute, 105)
  assert.deepEqual(a.messages.at(-1).data.slots[0],
    { startMs: at, open: 103, high: 104, low: 103, close: 104, volume: 2 })
  assert.equal(a.messages.at(-1).data.seq, 1)
  stream.remove(a)
  stream.remove(b)
  const c = join()
  assert.deepEqual(c.messages, [expected])
  assert.equal(calls.length, 1)
  assert.equal(sockets.length, 2)
})

test('late history does not replay or replace the established observation frontier', async t => {
  const { calls, sockets, join } = harness(t)
  const viewer = join()
  const socket = sockets[0]
  socket.accept()
  socket.quote(at - minute, 101)
  socket.quote(at, 102)
  const snapshot = viewer.messages.at(-1).data
  assert.equal(snapshot.closedBeforeMs, at)
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  assert.equal(viewer.messages.at(-1).type, 'minutes')
  socket.quote(at - minute, 99)
  const correction = viewer.messages.at(-1).data
  assert.equal(correction.epoch, snapshot.epoch)
  assert.equal(correction.seq, 2)
  assert.equal(correction.closedBeforeMs, at)
  assert.equal(correction.slot.close, 99)
})

test('a minute forming when requested stays excluded if the response crosses a UTC minute boundary', async t => {
  const { calls, setTime, join } = harness(t)
  const a = join()
  setTime(at + minute)
  calls[0].resolve(response([row(at), row(at - minute)]))
  await setImmediate()
  assert.deepEqual(a.messages[0].data.bars.map(bar => bar.startMs), [at - minute])
})

test('use a publication allowance, then share stale cache and refresh once on the next join', async t => {
  const { calls, join, setTime } = harness(t)
  const a = join()
  calls[0].resolve(response([row(at - minute), row(at - 2 * minute), row(at - 1440 * minute)]))
  await setImmediate()
  setTime(at + 2 * minute)
  const b = join()
  assert.equal(b.messages[0].data.stale, false)
  assert.equal(calls.length, 1)
  setTime(at + 3 * minute)
  const c = join()
  const d = join()
  assert.equal(calls.length, 2)
  assert.equal(c.messages[0].data.stale, true)
  assert.deepEqual(d.messages, c.messages)
  assert.deepEqual(c.messages[0].data.bars.map(bar => bar.startMs), [at - 2 * minute, at - minute])
  calls[1].resolve(response([row(at - minute, { close: 104 }), row(at + 2 * minute)]))
  await setImmediate()
  const updated = c.messages.at(-1)
  assert.equal(updated.data.stale, false)
  assert.deepEqual(updated.data.bars.map(bar => [bar.startMs, bar.close]),
    [[at - 2 * minute, 102.01], [at - minute, 104], [at + 2 * minute, 102.01]])
  for (const viewer of [a, b, d]) assert.deepEqual(viewer.messages.at(-1), updated)
  setTime(at + 3 * 1440 * minute)
  const e = join()
  assert.deepEqual(e.messages, [])
  assert.equal(calls.length, 3)
})

test('rate limits are shared for five minutes without interrupting quotes', async t => {
  const { calls, sockets, join, setTime } = harness(t)
  const a = join()
  calls[0].resolve(Response.json({ message: key }, { status: 429 }))
  await setImmediate()
  assert.deepEqual(a.messages, [{ type: 'history-error', code: 'rate-limit' }])
  sockets[0].accept()
  sockets[0].quote(at, 102)
  assert.equal(a.messages.at(-1).type, 'quote')
  assert.equal(a.closed, false)
  setTime(at + 4 * minute)
  assert.deepEqual(join().messages[0], { type: 'history-error', code: 'rate-limit' })
  assert.equal(calls.length, 1)
  setTime(at + 5 * minute)
  join()
  assert.equal(calls.length, 2)
})

test('invalid REST responses surface bounded statuses and leave live open', async t => {
  const valid = row(at - minute)
  for (const [label, result, code = 'invalid'] of [
    ['HTTP error', () => new Response(key, { status: 502 }), 'provider'],
    ['redirect', () => new Response(null, { status: 302, headers: { Location: 'https://other.invalid/' } }), 'provider'],
    ['invalid JSON', () => new Response('invalid ' + key)],
    ['declared size', () => new Response('{}', { headers: { 'content-length': '524289' } })],
    ['actual size', () => new Response('x'.repeat(524289))],
    ['row count', () => response(Array(1442).fill(valid))],
    ['provider status', () => response([valid], { status: 'error' })],
    ['symbol', () => response([valid], { meta: { symbol: 'BTC/EUR', interval: '1min' } })],
    ['interval', () => response([valid], { meta: { symbol, interval: '5min' } })],
    ['offset', () => response([{ ...valid, datetime: valid.datetime + '+05:00' }])],
    ['invalid date', () => response([{ ...valid, datetime: '2025-02-30 11:59:00' }])],
    ['seconds', () => response([row(at - 1000)])],
    ['OHLC order before cent rounding', () => response([{ ...valid, open: '105.104' }])],
    ['invalid decimal', () => response([{ ...valid, low: '-10' }])],
    ['unsafe price', () => response([{ ...valid, high: '1000000000000000' }])],
    ['no closed rows', () => response([row(at), row(at + minute)])],
  ]) await t.test(label, async t => {
    const { calls, sockets, join } = harness(t)
    const a = join()
    calls[0].resolve(result())
    await setImmediate()
    assert.deepEqual(a.messages, [{ type: 'history-error', code }])
    assert.equal(sockets[0].closed, false)
  })
})

test('cold stream failure is visible immediately while REST can still render history', async t => {
  const { calls, sockets, join } = harness(t)
  const a = join()
  sockets[0].onerror(new Error(key))
  assert.deepEqual(a.messages, [{ type: 'stream-down', code: 'provider' }])
  assert.equal(a.closed, false)
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  assert.deepEqual(a.messages.map(message => message.type), ['stream-down', 'minutes', 'error'])
  assert.equal(a.closed, true)

  const b = join()
  sockets[1].onerror(new Error(key))
  assert.deepEqual(b.messages.map(message => message.type), ['minutes', 'error'])
  assert.equal(b.closed, true)
  assert.equal(calls.length, 1)
})

test('timeout ends an unresponsive request and ignores its late result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, sockets, join } = harness(t, { historyTimeoutMs: 20 })
  const a = join()
  t.mock.timers.tick(20)
  await setImmediate()
  assert.ok(calls[0].options.signal.aborted)
  assert.deepEqual(a.messages, [{ type: 'history-error', code: 'timeout' }])
  assert.equal(a.closed, false)
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  assert.equal(a.messages.length, 1)
  sockets[0].accept()
  sockets[0].quote(at, 101)
  assert.equal(a.messages.at(-1).type, 'quote')
})

test('a reload can rejoin a pending flight, and final detach or server close cancels it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, sockets, join, stream } = harness(t, { historyIdleMs: 20 })
  const a = join()
  stream.remove(a)
  assert.equal(sockets[0].closed, true)
  t.mock.timers.tick(19)
  assert.equal(calls[0].options.signal.aborted, false)
  const b = join()
  t.mock.timers.tick(20)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.signal.aborted, false)
  stream.remove(b)
  t.mock.timers.tick(20)
  assert.equal(calls[0].options.signal.aborted, true)
  const c = join()
  assert.equal(calls.length, 2)
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  assert.deepEqual([a.messages, b.messages, c.messages], [[], [], []])
  stream.close()
  assert.equal(calls[1].options.signal.aborted, true)
  assert.equal(sockets[2].closed, true)
})

test('repeated abandon and rejoin cannot evade the REST request cooldown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, join, setTime, stream } = harness(t, { historyIdleMs: 20 })
  for (let i = 0; i < 2; i++) {
    stream.remove(join())
    t.mock.timers.tick(20)
  }
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call.options.signal.aborted))
  const third = join()
  assert.deepEqual(third.messages, [{ type: 'history-error', code: 'provider' }])
  assert.equal(calls.length, 2)
  setTime(at + minute)
  const next = join()
  assert.equal(calls.length, 3)
  calls[2].resolve(response([row(at)]))
  await setImmediate()
  assert.equal(next.messages.at(-1).type, 'minutes')
})
