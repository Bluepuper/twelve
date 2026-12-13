import assert from 'node:assert/strict'
import test from 'node:test'
import { createReplay } from '../fixtures/history.mjs'
import { ChartState } from '../../dist/core/index.js'
import { correction, FOCUS, MINUTE, minute, SECOND, SERIES, TIE } from '../fixtures/minutes.mjs'

const cursor = { symbol: SERIES.symbol, epoch: 'a', seq: 41, closedBeforeMs: FOCUS + MINUTE }
const hit = (second, firstProven = true) => ({ observedMs: FOCUS + second * SECOND, firstProven })
const parent = { open: 100, high: 101.40, low: 98.60, close: 100.30, volume: 60 }
const original = { upper: hit(12), lower: hit(36), provisionalOpen: false, first: 'upper' }
const revised = { ...original, lower: hit(6), first: 'lower' }

function load(slots = minute(), changed) {
  const state = new ChartState({ timeframeMs: MINUTE }, changed)
  const input = state.setSeries(SERIES)
  assert.equal(input.setHistory({ ...cursor, fromMs: slots[0].startMs, slots }), true)
  return { state, input }
}

test('exact 10:42 evidence, one reversal, untouched As seen, identical OHLCV and duplicate suppression', () => {
  const slots = minute()
  assert.equal(slots.length, 60)
  slots.forEach((slot, i) => assert.deepEqual(slot, {
    startMs: FOCUS + i * 1000, open: 100, high: i === 12 ? 101.4 : i === 59 ? 100.4 : 100.2,
    low: i === 36 ? 98.6 : 99.8, close: i === 59 ? 100.3 : 100, volume: 1,
  }))
  const observed = []
  let active
  const { state, input } = load(slots, () => { if (active) observed.push(active.detail.now.inspection.first) })
  const answer = state.inspect(FOCUS, 101, 99)
  assert.deepEqual(answer, original)
  answer.upper.observedMs = -1
  slots[12].high = 300
  state.pin()
  active = state
  const event = { ...cursor, seq: 42, slot: correction() }
  input.push(event)
  input.push(event)
  event.slot.low = 1
  assert.deepEqual(observed, ['lower'])
  const { seen, now, changes } = state.detail
  assert.deepEqual(seen.inspection, original)
  assert.deepEqual(now.inspection, revised)
  assert.deepEqual(seen.cursor, cursor)
  assert.equal(now.cursor.seq, 42)
  assert.deepEqual(changes, [{ startMs: FOCUS + 6_000, before: minute()[6], after: correction() }])
  for (const bar of [seen.bar, now.bar, state.bucket(FOCUS).bar]) assert.deepEqual(bar, parent)
})

test('10:41 is a tie at :12 and a pin stays on the exact minute through timeframe changes', () => {
  const { state } = load([...minute(TIE), ...minute()])
  const tie = { observedMs: TIE + 12_000, firstProven: true }
  assert.deepEqual(state.inspect(TIE, 101, 99), {
    first: 'unknown', reason: 'same-slot', upper: tie, lower: tie, provisionalOpen: false,
  })
  state.pin()
  state.setTimeframe(300_000)
  state.setTimeframe(900_000)
  assert.deepEqual([state.detail.startMs, state.detail.endMs], [TIE, FOCUS])
  assert.throws(() => state.inspect(FOCUS, 101, 99), RangeError)
  state.clearPin()
  assert.equal(state.detail, null)
})

test('early and late gaps, proven empty, no hits, single hits and provisional open', () => {
  const slots = minute()
  slots[6] = { startMs: FOCUS + 6_000, missing: true }
  const { state, input } = load(slots)
  assert.deepEqual(state.inspect(FOCUS, 101, 99), {
    upper: hit(12, false), lower: hit(36, false), first: 'unknown', reason: 'missing-coverage', provisionalOpen: false,
  })
  assert.deepEqual(state.inspect(FOCUS, 102, 98), {
    first: 'unknown', reason: 'missing-coverage', upper: 'unknown', lower: 'unknown', provisionalOpen: false,
  })
  state.inspect(FOCUS, 101, 99)
  state.pin()
  input.push({ ...cursor, seq: 42, slot: { startMs: FOCUS + 6_000, empty: true } })
  assert.deepEqual(state.detail.now.inspection, original)
  assert.equal(state.detail.changes.length, 1)
  assert.equal(state.detail.seen.inspection.reason, 'missing-coverage')
  state.clearPin()
  assert.deepEqual(state.inspect(FOCUS, 102, 98), {
    first: 'neither', upper: 'no-hit', lower: 'no-hit', provisionalOpen: false,
  })
  assert.equal(state.inspect(FOCUS, 101, 98).first, 'upper')
  assert.equal(state.inspect(FOCUS, 102, 99).first, 'lower')
  input.push({ ...cursor, seq: 43, slot: { startMs: FOCUS + 20_000, missing: true } })
  assert.deepEqual(state.inspect(FOCUS, 101, 99), { ...original, lower: hit(36, false) })
  assert.equal(state.inspect(FOCUS, 101, 98).lower, 'unknown')
  input.push({ ...cursor, seq: 44, slot: { startMs: FOCUS, missing: true } })
  assert.equal(state.inspect(FOCUS, 101, 99).provisionalOpen, true)
})

test('levels and pin use one shared pair, preserve the original and never follow a corrected open', () => {
  const { state, input } = load()
  for (const levels of [[100, 99], [101, 100], [101.001, 99], [101, NaN]]) {
    assert.throws(() => state.inspect(FOCUS, ...levels), RangeError)
  }
  state.inspect(FOCUS, 101, 99)
  state.pin()
  input.push({ ...cursor, seq: 42, slot: correction() })
  state.setLevels(102, 98)
  for (const source of [state.detail.now, state.detail.seen]) assert.equal(source.inspection.first, 'neither')
  state.restoreLevels()
  assert.deepEqual(state.detail.now.inspection, revised)
  assert.deepEqual(state.detail.seen.inspection, original)
  input.push({ ...cursor, seq: 43, slot: { ...minute()[0], open: 102, high: 102 } })
  assert.equal(state.detail.upper, 101)
  assert.equal(state.detail.lower, 99)
  assert.deepEqual(state.detail.now.inspection.upper, hit(0))
  assert.equal(state.detail.seen.bar.open, 100)
  assert.equal(state.detail.now.bar.open, 102)
})

test('15m resolves adjacent hits, a one-second revision and a gap across all 900 source slots', () => {
  const start = Math.floor(FOCUS / 900_000) * 900_000
  const slots = Array.from({ length: 900 }, (_, i) => ({
    ...minute()[0], startMs: start + i * SECOND,
  }))
  slots[446].high = 101
  slots[447].low = 99
  const state = new ChartState({ timeframeMs: 900_000 })
  const input = state.setSeries(SERIES)
  const reference = { ...cursor, closedBeforeMs: start + 900_000 }
  assert.ok(input.setHistory({ ...reference, fromMs: start, slots }))
  const result = state.inspect(start, 101, 99)
  assert.equal(result.first, 'upper')
  assert.equal(result.lower.observedMs - result.upper.observedMs, SECOND)
  state.pin()
  input.push({ ...reference, seq: 42, slot: { ...slots[445], low: 98.9 } })
  assert.equal(state.detail.now.inspection.first, 'lower')
  assert.equal(state.detail.changes.length, 1)
  input.push({ ...reference, seq: 43, slot: { startMs: slots[445].startMs, missing: true } })
  assert.equal(state.detail.now.inspection.reason, 'missing-coverage')
  assert.equal(state.detail.now.slots.length, 900)
})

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
