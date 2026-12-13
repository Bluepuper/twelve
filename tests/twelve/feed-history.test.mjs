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
