import assert from 'node:assert/strict'
import test from 'node:test'
import { Data, DAY } from '../../dist/core/data.js'

const MINUTE = 60_000
const baseMs = MINUTE / 2
const symbol = 'TEST'
const cursor = { symbol, epoch: 'initial', seq: 0 }
const setup = () => new Data({ symbol, baseMs, tickSize: 0.01 })
const price = (startMs, open) => ({ startMs, open, high: open + 1, low: open - 1, close: open + 0.25, volume: 2 })
const missing = startMs => ({ startMs, missing: true })
const empty = startMs => ({ startMs, empty: true })

test('unordered explicit coverage wraps UTC zero and rejects duplicate or aliased snapshot slots atomically', () => {
  const data = setup()
  const fromMs = -DAY / 2
  const closedBeforeMs = DAY / 2
  const beforeZero = price(-baseMs, 200)
  const early = price(fromMs, 100)
  const latest = price(closedBeforeMs - baseMs, 300)
  const slots = Array.from({ length: DAY / baseMs }, (_, i) => missing(fromMs + i * baseMs))
  slots[0] = early
  slots[slots.length / 2 - 1] = beforeZero
  slots[slots.length / 2 + 1] = empty(baseMs)
  slots[slots.length - 1] = latest
  const initial = { ...cursor, fromMs, closedBeforeMs, slots: slots.toReversed() }
  assert.ok(data.replace(initial))
  assert.deepEqual(data.read(fromMs), early)
  assert.deepEqual(data.read(-baseMs), beforeZero)
  assert.deepEqual(data.read(0), missing(0))
  assert.deepEqual(data.read(baseMs), empty(baseMs))
  assert.equal(data.lastPrice, latest.close)
  assert.equal(data.read(closedBeforeMs), null)

  const liveBucket = data.bucket(-MINUTE, MINUTE)
  for (const bad of [slots[2], price(fromMs + DAY, 900), price(fromMs - DAY, 900)]) {
    const corrupted = { ...initial, epoch: 'new', slots: [bad, ...slots.slice(1)] }
    assert.equal(data.replace(corrupted), null)
    assert.equal(data.cursor.epoch, cursor.epoch)
    assert.equal(data.bucket(-MINUTE, MINUTE), liveBucket)
    assert.deepEqual(data.read(fromMs), early)
  }

  let seq = 0
  const push = (end, slot) => data.push({ ...cursor, seq: ++seq, closedBeforeMs: end, slot })
  const next = closedBeforeMs + baseMs
  assert.deepEqual(push(next, missing(closedBeforeMs)).gaps, [[closedBeforeMs, next]])
  assert.equal(data.firstMs, fromMs + baseMs)
  assert.equal(data.read(fromMs), null)
  assert.deepEqual(data.read(closedBeforeMs), missing(closedBeforeMs))
  assert.deepEqual(push(next, price(fromMs, 900)).gaps, [])
  assert.deepEqual(data.read(closedBeforeMs), missing(closedBeforeMs))

  const correction = price(closedBeforeMs, 400)
  assert.deepEqual(push(next, correction).gaps, [])
  assert.equal(data.lastPriceMs, correction.startMs)
  assert.deepEqual(push(next, empty(closedBeforeMs)).gaps, [])
  assert.equal(data.lastPriceMs, latest.startMs)
  assert.deepEqual(data.read(closedBeforeMs), empty(closedBeforeMs))
  assert.deepEqual(push(next, missing(closedBeforeMs)).gaps, [[closedBeforeMs, next]])
  assert.deepEqual(push(next, missing(closedBeforeMs)).gaps, [])

  const rebound = { ...cursor, epoch: 'new', fromMs: fromMs + baseMs, closedBeforeMs: next,
    slots: [...slots.slice(1), missing(closedBeforeMs)] }
  assert.deepEqual(data.replace(rebound)?.gaps, [])
  const farEnd = next + 400 * DAY + 2 * baseMs
  const far = price(farEnd - 2 * baseMs, 500)
  const jump = data.push({ ...rebound, seq: 1, closedBeforeMs: farEnd, slot: far })
  assert.deepEqual(jump?.gaps, [[farEnd - DAY, far.startMs], [far.startMs + baseMs, farEnd]])
  assert.equal(data.read(closedBeforeMs), null)
  assert.deepEqual(data.read(far.startMs), far)
  assert.deepEqual(data.read(farEnd - baseMs), missing(farEnd - baseMs))
  assert.equal(data.lastPrice, far.close)
})

test('an older live price never aliases a newer historical minute at the same UTC day offset', () => {
  const data = setup()
  const live = price(0, 100)
  assert.ok(data.replace({ ...cursor, fromMs: 0, closedBeforeMs: MINUTE, slots: [live, empty(baseMs)] }))
  const candle = { startMs: DAY, open: 500, high: 502, low: 499, close: 501 }
  assert.ok(data.setMinutes({ symbol, stale: true, bars: [candle] }))
  assert.equal(data.lastPriceMs, DAY)
  assert.equal(data.lastPrice, candle.close)
  assert.equal(data.read(DAY), null)
  assert.deepEqual(data.read(0), live)
  assert.equal(data.cursor.closedBeforeMs, MINUTE)
})
