import test from 'node:test'
import assert from 'node:assert/strict'
import { openQuotes, QUOTES, streamConnection } from '../../demo/reference-feed.js'

const minutes = { type: 'minutes', data: { symbol: QUOTES.symbol, stale: false, bars: [
  { startMs: 60_000, open: 100, high: 102, low: 99, close: 101 },
] } }
const cursor = { symbol: QUOTES.symbol, epoch: 'test', seq: 1, closedBeforeMs: 123_000 }
const snapshot = { type: 'snapshot', data: cursor }

function transport(t, callbacks) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let client
  const dispose = openQuotes(QUOTES, {
    origin: 'http://localhost', socket: () => client = { close() {} }, ...callbacks,
  })
  t.after(dispose)
  t.mock.timers.tick(1)
  const receive = client.onmessage
  return { dispose, send: message => receive({ data: JSON.stringify(message) }) }
}

test('minutes never satisfy either live deadline, even when repeated after a snapshot', async t => {
  for (const live of [false, true]) {
    await t.test(live ? 'heartbeat deadline' : 'initial deadline', sub => {
      const log = []
      const { send } = transport(sub, {
        minutes: data => log.push(data.symbol), snapshot: () => log.push('snapshot'),
        disconnected: reason => log.push(reason),
      })
      if (live) send(snapshot)
      sub.mock.timers.tick((live ? 10_000 : 180_000) - 10)
      send(minutes)
      assert.deepEqual(log, live ? ['snapshot', QUOTES.symbol] : [QUOTES.symbol])
      sub.mock.timers.tick(10)
      assert.equal(log.at(-1), 'timeout')
      const before = log.length
      send(minutes)
      assert.equal(log.length, before)
    })
  }
})

test('refreshes, errors and late frames cannot change a live cursor or revive a disposed feed', t => {
  const log = []
  const { send, dispose } = transport(t, {
    minutes: data => log.push(data.stale ? 'stale' : 'fresh'),
    snapshot: () => log.push('snapshot'), event: data => log.push(data.seq),
    historyError: reason => log.push(reason), disconnected: () => assert.fail('Unexpected disconnect'),
  })
  send({ type: 'minutes', data: { ...minutes.data, stale: true } })
  send(snapshot)
  send({ type: 'history-error', code: 'rate-limit' })
  send(minutes)
  send({ type: 'event', data: { ...cursor, seq: 2 } })
  send({ type: 'heartbeat', ...cursor, seq: 2 })
  dispose()
  send(minutes)
  send({ type: 'history-error', code: 'provider' })
  t.mock.timers.tick(180_000)
  assert.deepEqual(log, ['stale', 'snapshot', 'rate-limit', 'fresh', 2])
})

test('quote previews preserve both clocks without advancing the provider cursor or heartbeat', t => {
  const log = []
  const { send } = transport(t, {
    quote: value => log.push(value), disconnected: code => log.push(code), snapshot() {},
  })
  const stamp = cursor.closedBeforeMs
  const quote = { timestampMs: stamp, price: 102 }
  const pending = { startMs: stamp, open: 100, high: 103, low: 99, close: 102, volume: 4 }
  send(snapshot)
  send({ type: 'quote', ...quote })
  t.mock.timers.tick(9500)
  send({ type: 'quote', ...quote, receivedMs: stamp + 9420, cached: true, partialStart: true, pending: { ...pending, debug: 'ignore' } })
  t.mock.timers.tick(500)
  assert.deepEqual(log, [quote, { ...quote, receivedMs: stamp + 9420, cached: true, partialStart: true, pending }, 'timeout'])
})

test('malformed quote clocks and inconsistent preview prices cannot reach the display', async t => {
  const timestampMs = cursor.closedBeforeMs
  const quote = { type: 'quote', timestampMs, price: 100 }
  const bar = { startMs: timestampMs, open: 99, high: 101, low: 98, close: 100, volume: 3 }
  for (const change of [
    { receivedMs: 5.5 }, { receivedMs: -1 }, { timestampMs: timestampMs + 1 },
    { cached: true }, { cached: 1, receivedMs: timestampMs }, { partialStart: 'yes' },
    { pending: null }, { pending: { ...bar, startMs: timestampMs - 1000 } },
    { pending: { ...bar, close: 101 } }, { pending: { ...bar, volume: 0 } },
    { pending: { ...bar, low: 101 } },
  ]) await t.test(JSON.stringify(change), sub => {
    let failures = 0
    const { send } = transport(sub, { quote: () => assert.fail('Invalid preview'), disconnected: () => failures++ })
    send({ ...quote, ...change })
    send(quote)
    assert.equal(failures, 1)
  })
})

test('a disconnected or superseded socket cannot publish a preview into a new chart handle', () => {
  const attempts = []
  const log = []
  const connection = streamConnection(QUOTES, {
    setSeries: () => ({ disconnected() {} }), quote: value => log.push(value),
    feed(series, handlers) { attempts.push(handlers); return () => {} },
  })
  connection.start()
  attempts[0].quote('first')
  connection.disconnect()
  attempts[0].quote('paused')
  connection.start()
  attempts[0].quote('old')
  attempts[1].quote('new')
  connection.destroy()
  attempts[1].quote('destroyed')
  assert.deepEqual(log, ['first', 'new'])
})

test('only live acceptance resets backoff, invalid minutes do not reject live history', () => {
  let exhausted = 0
  const attempts = []
  const log = []
  const connection = streamConnection(QUOTES, {
    feed(series, handlers) { attempts.push(handlers); return () => {} },
    setSeries: () => ({ setMinutes: data => data === minutes.data, setHistory: () => true }),
    history: stale => log.push(stale), historyError: reason => log.push(reason),
    accepted: () => assert.fail('Unexpected snapshot'), rejected: () => assert.fail('Unexpected recovery'),
    exhausted: () => exhausted++,
  })
  connection.start()
  for (let i = 0; i <= 5; i++) {
    attempts.at(-1).minutes(minutes.data)
    attempts.at(-1).minutes(null)
    connection.resync()
  }
  connection.destroy()
  attempts.at(-1).minutes(minutes.data)
  assert.equal(exhausted, 1)
  assert.equal(attempts.length, 6)
  assert.deepEqual(log, Array(6).fill([false, 'unavailable']).flat())
})

test('invalid envelopes and heartbeats close the feed once and ignore late events', async t => {
  const faults = [
    { type: 'heartbeat', ...cursor, seq: 2 },
    { type: 'heartbeat', ...cursor, epoch: 'another' },
    snapshot, { type: 'unexpected' }, null,
  ]
  for (const fault of faults) {
    await t.test(JSON.stringify(fault), sub => {
      let signals = 0
      const { send, dispose } = transport(sub, {
        snapshot() {}, event: () => assert.fail('Late callback'), disconnected() { signals++ },
      })
      send(snapshot)
      send(fault)
      send({ type: 'event', data: { ...cursor, seq: 2 } })
      dispose()
      assert.equal(signals, 1)
    })
  }
})

test('retry backoff stops after five waits, manual retry and accepted history reset it', () => {
  const pending = []
  let exhausted = 0
  let disposals = 0
  const connection = streamConnection(QUOTES, {
    setSeries: () => ({ setHistory: () => true, disconnected() {} }),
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
  connection.disconnect()
  connection.resync()
  connection.destroy()
  connection.start()
  assert.equal(pending.length, 9)
  assert.equal(disposals, pending.length)
})
