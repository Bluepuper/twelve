import test from 'node:test'
import assert from 'node:assert/strict'
import { openQuotes, QUOTES } from '../../demo/reference-feed.js'
import { createObservations } from '../../server/observations.mjs'
import { startServer } from '../../server/server.mjs'

const from = Date.UTC(2026, 0, 1)
const at = seconds => from + seconds * 1000
const quote = (seconds, price = 100) => ({ type: 'quote', timestampMs: at(seconds), price })

function throughAdapter(t, snapshot, disconnected = () => assert.fail('Unexpected disconnect')) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let client
  const dispose = openQuotes(QUOTES, {
    origin: 'http://localhost', socket: () => client = { close() {} }, snapshot, disconnected,
    event: () => assert.fail('Unexpected mutation'),
  })
  t.after(dispose)
  t.mock.timers.tick(1)
  const receive = client.onmessage
  return (type, data) => receive({ data: JSON.stringify({ type, data }) })
}

test('compact wire snapshots preserve gaps and late observations in shuffled order', t => {
  const observations = createObservations()
  for (const input of [{ ...quote(0), partialStart: true }, quote(240), quote(45, 98), quote(2, 101), quote(2, 102), quote(240, 200)]) {
    observations.push(input)
  }
  const wire = observations.snapshot({ compact: true })
  const dense = observations.snapshot()
  assert.equal(wire.encoding, 'sparse-v1')
  assert.deepEqual(wire.observed.map(bar => bar.startMs), [at(0), at(45), at(2)])
  assert.equal(wire.missingCount, 237)
  assert.equal('slots' in wire, false)
  const received = []
  throughAdapter(t, snapshot => received.push(snapshot))('snapshot', wire)
  assert.deepEqual(received, [dense])
  assert.equal(received[0].slots[0].partialStart, true)
  assert.deepEqual(received[0].slots[2], { startMs: at(2), open: 101, high: 102, low: 101, close: 102, volume: 2 })
})

test('an empty observed window expands to one day of missing seconds', t => {
  const observations = createObservations()
  observations.push(quote(0))
  observations.push(quote(2 * 86_400))
  const wire = observations.snapshot({ compact: true })
  assert.equal(wire.missingCount, 86_400)
  assert.deepEqual(wire.observed, [])
  throughAdapter(t, snapshot => {
    assert.deepEqual(snapshot, observations.snapshot())
    assert.deepEqual(snapshot.slots[0], { startMs: at(86_400), missing: true })
    assert.deepEqual(snapshot.slots.at(-1), { startMs: at(2 * 86_400 - 1), missing: true })
  })('snapshot', wire)
})

test('short sparse and long dense windows retain the legacy snapshot', t => {
  const observations = createObservations()
  observations.push(quote(0))
  observations.push(quote(61))
  const small = observations.snapshot({ compact: true })
  assert.deepEqual(small, observations.snapshot())
  assert.equal(small.slots.length, 61)
  observations.push(quote(63))
  for (let i = 64; i <= 480; i++) observations.push(quote(i))
  const dense = observations.snapshot({ compact: true })
  assert.deepEqual(dense, observations.snapshot())
  assert.equal(dense.slots.length, 480)
  assert.equal(dense.slots.filter(bar => bar.missing).length, 61)
  const received = []
  throughAdapter(t, snapshot => received.push(snapshot))('snapshot', dense)
  assert.deepEqual(received, [dense])
})

test('invalid or ambiguous compact data disconnects the handle before any snapshot can commit', async t => {
  const row = { startMs: from, open: 100, high: 102, low: 99, close: 101, volume: 1 }
  const valid = { symbol: QUOTES.symbol, epoch: 'epoch', seq: 2, encoding: 'sparse-v1',
    fromMs: from, closedBeforeMs: at(90), observed: [row], missingCount: 89 }
  for (const [label, patch] of [
    ['unknown tag', { encoding: 'unknown' }],
    ['missing tag', { encoding: undefined }],
    ['mixed dense and compact forms', { slots: [] }],
    ['symbol mismatch', { symbol: 'ETH/USD' }],
    ['invalid epoch', { epoch: ' ' }],
    ['invalid sequence', { seq: 0 }],
    ['invalid bounds type', { fromMs: { valueOf: null, toString: null } }],
    ['misaligned range', { closedBeforeMs: at(90) + 1 }],
    ['negative range', { closedBeforeMs: at(-1) }],
    ['larger than one day', { closedBeforeMs: at(86_401), missingCount: 86_400 }],
    ['ambiguous count', { missingCount: 88 }],
    ['negative count', { missingCount: -1 }],
    ['duplicate second', { observed: [row, row], missingCount: 88 }],
    ['observation before the range', { observed: [{ ...row, startMs: at(-1) }] }],
    ['observation on the frontier', { observed: [{ ...row, startMs: at(90) }] }],
    ['misaligned second', { observed: [{ ...row, startMs: from + 1 }] }],
    ['explicit missing flag', { observed: [{ ...row, missing: true }] }],
    ['verified empty flag', { observed: [{ ...row, empty: true }] }],
    ['quote count zero', { observed: [{ ...row, volume: 0 }] }],
    ['invalid partial start', { observed: [{ ...row, partialStart: 1 }] }],
    ['inverted OHLC', { observed: [{ ...row, high: 98 }] }],
  ]) await t.test(label, sub => {
    const statuses = []
    const send = throughAdapter(sub, () => assert.fail('Malformed snapshot committed'), reason => statuses.push(reason))
    send('snapshot', { ...valid, ...patch })
    send('snapshot', valid)
    assert.deepEqual(statuses, ['provider'])
  })
})

test('loopback reopens a compact window with the same epoch and subsequent corrections', { timeout: 10_000 }, async t => {
  let upstream, sockets = 0
  const server = await startServer({ port: 0, apiKey: 'fixture', now: () => at(600),
    openSocket() {
      const current = upstream = { close() {}, send(text) {
        if (JSON.parse(text).action !== 'subscribe') return
        current.onmessage({ data: JSON.stringify({ event: 'subscribe-status', status: 'ok',
          success: [{ symbol: QUOTES.symbol }] }) })
        current.receive(sockets === 1 ? 0 : 241, 101)
        if (sockets === 1) current.receive(240, 102)
      }, receive(timestamp, price) {
        current.onmessage({ data: JSON.stringify({ event: 'price', symbol: QUOTES.symbol,
          timestamp: at(timestamp) / 1000, price }) })
      } }
      sockets++
      queueMicrotask(() => current.onopen())
      return current
    },
  })
  t.after(() => server.close())

  const frames = []
  function connect() {
    const snapshot = Promise.withResolvers()
    const update = Promise.withResolvers()
    const disconnected = Promise.withResolvers()
    const dispose = openQuotes(QUOTES, {
      origin: server.origin,
      socket(endpoint) {
        const socket = new WebSocket(endpoint, { headers: { Origin: server.origin } })
        socket.addEventListener('message', ({ data }) => {
          const frame = JSON.parse(data)
          if (frame.type === 'snapshot') frames.push(frame.data.encoding)
        })
        return socket
      },
      snapshot: snapshot.resolve, event: update.resolve, disconnected: disconnected.resolve,
    })
    t.after(dispose)
    return { snapshot: snapshot.promise, update: update.promise, disconnected: disconnected.promise }
  }
  const first = connect()
  const initial = await first.snapshot
  assert.equal(initial.slots.length, 240)
  upstream.receive(2, 99)
  assert.equal((await first.update).slot.low, 99)
  upstream.onerror()
  assert.equal(await first.disconnected, 'provider')

  const rejoined = connect()
  const restored = await rejoined.snapshot
  assert.deepEqual(frames, ['sparse-v1', 'sparse-v1'])
  assert.equal(sockets, 2)
  assert.equal(restored.epoch, initial.epoch)
  assert.equal(restored.seq, initial.seq + 2)
  assert.equal(restored.closedBeforeMs, at(241))
  assert.deepEqual(restored.slots[2], { startMs: at(2), open: 99, high: 99, low: 99, close: 99, volume: 1 })
  assert.deepEqual(restored.slots[3], { startMs: at(3), missing: true })
  upstream.receive(2, 98)
  const update = await rejoined.update
  assert.equal(update.seq, restored.seq + 1)
  assert.equal(update.closedBeforeMs, restored.closedBeforeMs)
  assert.equal(update.slot.low, 98)
})
