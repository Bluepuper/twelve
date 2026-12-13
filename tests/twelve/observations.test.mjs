import test from 'node:test'
import assert from 'node:assert/strict'
import { Data } from '../../dist/core/data.js'
import { QUOTES } from '../../demo/reference-feed.js'
import { createObservations, readQuote } from '../../server/observations.mjs'

const t0 = 1_710_000_000
const at = offset => (t0 + offset) * 1000
const input = (offset, price) => readQuote({ symbol: 'BTC/USD', timestamp: t0 + offset, price })

test('project only UTC and cents, reject malformed, mis-scaled or unrelated provider values', () => {
  const valid = { symbol: 'BTC/USD', timestamp: t0, price: 100.005 }
  assert.deepEqual(readQuote({ ...valid, day_volume: 1200, message: 'private' }),
    { type: 'quote', timestampMs: at(0), price: 100.01 })
  for (const patch of [
    { symbol: 'BTC/EUR' }, { timestamp: -1 }, { timestamp: t0 * 1000 },
    { timestamp: t0 + .5 }, { timestamp: Math.ceil(Date.now() / 1000) + 3000 },
    { price: 0 }, { price: NaN }, { price: '95801.02' }, { price: 1e26 }, { price: Infinity },
  ]) assert.equal(readQuote({ ...valid, ...patch }), undefined)
})

test('wait for a later provider second, count quotes and revise gaps without rewinding the last quote', () => {
  const feed = createObservations()
  const chart = new Data(QUOTES)
  for (const price of [100, 101.003, 99, 99.004, 100.5]) assert.equal(feed.push(input(0, price)), undefined)
  assert.equal(feed.snapshot(), undefined)
  feed.push(input(3, 101))
  const first = { startMs: at(0), open: 100, high: 101, low: 99, close: 100.5, volume: 5 }
  const history = feed.snapshot()
  assert.equal(history.seq, 1)
  assert.equal(history.closedBeforeMs, at(3))
  assert.deepEqual(history.slots, [first, { startMs: at(1), missing: true }, { startMs: at(2), missing: true }])
  assert.ok(chart.replace(history))

  const late = feed.push(input(0, 97.75))
  assert.deepEqual(late.slot, { ...first, low: 97.75, close: 97.75, volume: 6 })
  assert.equal(late.closedBeforeMs, at(3))
  assert.ok(chart.push(late))
  const filled = feed.push(input(1, 98))
  assert.equal(filled.seq, 3)
  assert.ok(chart.push(filled))
  assert.deepEqual(feed.latest(), input(3, 101))
  assert.equal(feed.push(input(-1, 90)), undefined)

  const advance = feed.push(input(7, 102))
  assert.equal(advance.seq, 4)
  assert.deepEqual(chart.push(advance).gaps, [[at(4), at(7)]])
  const restored = feed.snapshot()
  assert.deepEqual(restored.slots, restored.slots.map(slot => chart.read(slot.startMs)))
  assert.equal(chart.lastPrice, 101)
  assert.ok(chart.replace(restored))
  assert.deepEqual(chart.bucket(at(0), 60_000).bar,
    { open: 100, high: 101, low: 97.75, close: 101, volume: 8 })
})

test('bound retained seconds, ignore expired quotes and keep discontinuities missing', () => {
  const feed = createObservations()
  feed.push(input(0, 101))
  feed.push(input(1, 102))
  feed.push(input(86_401, 103))
  const day = feed.snapshot()
  assert.equal(day.slots.length, 86_400)
  assert.equal(day.fromMs, at(1))
  assert.equal(day.slots[0].close, 102)
  assert.ok(day.slots.slice(1).every(slot => slot.missing === true))
  assert.equal(feed.push(input(0, 100)), undefined)
  feed.push(input(300_000, 104))
  const after = feed.snapshot()
  assert.equal(after.fromMs, at(300_000 - 86_400))
  assert.equal(after.slots.length, 86_400)
  assert.ok(after.slots.every(slot => slot.missing === true))
  assert.equal(after.seq, 3)
})
