import assert from 'node:assert/strict'
import test from 'node:test'
import { Data } from '../../dist/core/data.js'
import { entryTiming } from '../../dist/core/entry-timing.js'
import { ChartState } from '../../dist/core/index.js'
import { measure } from '../../dist/core/measure.js'
import { createReplay } from '../fixtures/history.mjs'
import { FOCUS, MINUTE as M, SECOND as S, SERIES, TIE } from '../fixtures/minutes.mjs'

const at = minute => Date.UTC(2026, 0, 12, 10, minute)
const bar = (startMs, high = 100, low = 100, open = 100) => ({ startMs, open, high, low, close: 100, volume: 1 })
const missing = startMs => ({ startMs, missing: true })
const empty = startMs => ({ startMs, empty: true })
const history = bars => ({ symbol: SERIES.symbol, bars, stale: false })
const outcomes = state => state.getEntryTiming().cells.map(cell => cell.outcome)

function load(slots, baseMs = M, quoteStream = false) {
  const state = new ChartState({ timeframeMs: M, quoteStream })
  const series = { ...SERIES, baseMs }
  const input = state.setSeries(series)
  const snapshot = { symbol: series.symbol, epoch: 'A', seq: 0, fromMs: 0, closedBeforeMs: slots.length * baseMs, slots }
  assert.ok(input.setHistory(snapshot))
  let seq = 0
  const push = (slot, closedBeforeMs = snapshot.closedBeforeMs) => input.push({ ...snapshot, seq: ++seq, slot, closedBeforeMs })
  return { state, input, push, series }
}

test('published replay at 101 / 99 yields 15 upper, 16 lower and 12 unresolved starts with one fixed UTC end', () => {
  const { slots } = createReplay().snapshot()
  const recent = slots.filter(s => s.startMs >= at(0))
  const bars = Array.from({ length: 43 }, (_, i) => {
    const minute = recent.slice(i * 60, (i + 1) * 60)
    return {
      startMs: at(i), open: minute[0].open, close: minute.at(-1).close,
      high: Math.max(...minute.map(s => s.high)), low: Math.min(...minute.map(s => s.low)),
    }
  })
  const state = new ChartState({ timeframeMs: 15 * M, quoteStream: true, showLevelComparison: false })
  assert.ok(state.setSeries(SERIES).setMinutes(history(bars)))
  assert.equal(state.frontierMs, null)
  state.setRange(at(43), at(0))
  assert.deepEqual(state.defaultEntryLevels(), { upper: 100.7, lower: 99.3 })
  state.setEntryTiming(101, 99)
  const result = state.getEntryTiming()
  assert.deepEqual([result.startMs, result.endMs, result.upper, result.lower], [at(0), at(43), 101, 99])
  assert.deepEqual(result.cells, bars.map(({ startMs, open }, i) => ({
    startMs, open, outcome: i < 15 ? 'upper' : i < 31 ? 'lower' : 'unknown',
    reason: i < 31 ? 'touch' : 'same-slot', resolutionMs: M,
    evidenceMs: at(i <= 13 ? 13 : i === 14 ? 14 : i <= 30 ? 30 : i <= 41 ? 41 : 42),
  })))
  for (const duration of [M, 5 * M, S, 15 * M]) {
    state.setTimeframe(duration)
    assert.deepEqual(state.getEntryTiming(), result)
  }
  result.cells[0].outcome = 'neither'
  result.cells.length = 1
  assert.equal(state.getEntryTiming().cells.length, 43)
  assert.equal(state.getEntryTiming().cells[0].outcome, 'upper')
  state.setRange(at(31), at(41)) // Exclude the first tie and all later evidence.
  assert.deepEqual(outcomes(state), Array(10).fill('neither'))
})

test('all five outcomes respect equality, both sides of a gap, empty minutes and the exclusive end', () => {
  const { state, push } = load([
    bar(0, 101), bar(M), missing(2 * M), bar(3 * M, 100, 99), bar(4 * M),
    bar(5 * M, 101, 98, 101), bar(6 * M), empty(7 * M), bar(8 * M, 102),
  ])
  state.setRange(0, 8 * M)
  state.setEntryTiming(101, 99)
  assert.deepEqual(outcomes(state), ['upper', 'unknown', 'unknown', 'lower', 'upper', 'ineligible', 'neither', 'unknown'])
  const { cells } = state.getEntryTiming()
  assert.deepEqual(cells.map(c => c.reason), ['touch', 'gap', 'missing-open', 'touch', 'touch', 'outside', 'no-touch', 'missing-open'])
  assert.deepEqual(cells.map(c => c.evidenceMs), [0, 2 * M, 2 * M, 3 * M, 5 * M, 5 * M, null, 7 * M])
  assert.equal(cells[6].resolutionMs, null)
  push(empty(2 * M))
  assert.equal(outcomes(state)[1], 'lower')
  for (const open of [99, 98, 102]) {
    push(bar(5 * M, 102, 98, open))
    // A known opening touch resolves order for an earlier start, even in a bar spanning both levels.
    assert.deepEqual(outcomes(state).slice(4, 6), [open <= 99 ? 'lower' : 'upper', 'ineligible'])
  }
})

test('finer evidence stops at the first gap, tie or touch and distinguishes missing from provisional opens', () => {
  const q = M / 4
  const { state, push } = load([
    bar(0), missing(q), bar(2 * q, 101), bar(3 * q, 100, 99),
    bar(M), bar(M + q, 101), missing(M + 2 * q), bar(M + 3 * q, 100, 99),
    missing(2 * M), bar(2 * M + q, 102, 99, 102), empty(2 * M + 2 * q), empty(2 * M + 3 * q),
    empty(3 * M), bar(3 * M + q, 101, 99), bar(3 * M + 2 * q, 102), empty(3 * M + 3 * q),
  ], q)
  state.setRange(0, 4 * M)
  state.setEntryTiming(101, 99)
  const { cells } = state.getEntryTiming()
  assert.deepEqual(cells.map(c => c.reason), ['gap', 'touch', 'provisional-open', 'same-slot'])
  assert.deepEqual(cells.map(c => c.open), [100, 100, null, 100])
  assert.deepEqual(cells.map(c => c.evidenceMs), [q, M + q, 2 * M, 3 * M + q])
  assert.equal(cells[3].resolutionMs, q)
  assert.deepEqual(outcomes(state), ['unknown', 'upper', 'unknown', 'unknown'])
  push(empty(q))
  push(empty(2 * M))
  assert.deepEqual(outcomes(state), ['upper', 'upper', 'ineligible', 'unknown'])
  push({ ...bar(M, 101), partialStart: true })
  assert.equal(state.getEntryTiming().cells[1].reason, 'provisional-open')
  push(empty(M + 2 * q))
  assert.equal(outcomes(state)[1], 'upper') // Complete coverage resolves the partial-start warning.
})

test('adjacent ticks that round to the same price still touch either boundary', () => {
  // With a .01 tick these are distinct integer tick counts. The chart's
  // canonical decimal price for both is the boundary itself.
  const inside = 59_999_999_999_999.875
  const limit = 59_999_999_999_999.88
  const { state } = load([bar(0, inside), bar(M, 100, -inside)])
  assert.equal(state.bucket(0).bar.high, limit)
  assert.equal(state.bucket(M).bar.low, -limit)
  state.setRange(0, 2 * M)
  state.setEntryTiming(limit, 99)
  assert.equal(outcomes(state)[0], 'upper')
  state.setEntryTiming(101, -limit)
  assert.equal(outcomes(state)[1], 'lower')
})

test('a correction scans only the changed minute again and new levels re-evaluate the evidence', t => {
  const data = new Data(SERIES)
  const slots = Array.from({ length: 180 }, (_, i) => bar(i * S, 100 + Math.max(0, i % 60 - 57)))
  const cursor = { symbol: SERIES.symbol, epoch: 'A', seq: 0, closedBeforeMs: 3 * M }
  assert.ok(data.replace({ ...cursor, fromMs: 0, slots }))
  const { mock } = t.mock.method(data, 'readCandidate')
  function times(upper, lower) {
    const range = measure(data, 0, 3 * M, false, 0)
    mock.resetCalls()
    return entryTiming(data, range, upper, lower).cells.map(cell => cell.evidenceMs)
  }
  const last = second => [0, M, 2 * M].map(start => start + second * S)
  assert.deepEqual(times(101, 99), last(58))
  assert.ok(data.push({ ...cursor, seq: 1, slot: bar(M + 57 * S, 100, 99) }))
  assert.deepEqual(times(101, 99), [58 * S, M + 57 * S, 2 * M + 58 * S])
  assert.equal(mock.callCount(), 58)
  assert.deepEqual(times(102, 99), [59 * S, M + 57 * S, 2 * M + 59 * S])
  assert.deepEqual(times(102, 98), last(59))
})

test('a published minute owns sparse overlaps until the live minute has full coverage', () => {
  const q = M / 4
  const { state, input, push } = load([bar(0), bar(q, 100, 99), missing(2 * q), bar(3 * q, 101)], q, true)
  state.setRange(0, M)
  state.setEntryTiming(101, 99)
  assert.deepEqual(outcomes(state), ['lower'])
  assert.ok(input.setMinutes(history([bar(0, 101, 99)])))
  assert.deepEqual(state.getEntryTiming().cells[0], {
    startMs: 0, open: 100, outcome: 'unknown', reason: 'same-slot', evidenceMs: 0, resolutionMs: M,
  })
  push(empty(2 * q))
  assert.deepEqual(outcomes(state), ['lower'])
  assert.equal(state.getEntryTiming().cells[0].evidenceMs, q)
  push(missing(2 * q))
  assert.deepEqual(outcomes(state), ['unknown'])
  assert.ok(input.setMinutes(history([bar(0, 101)])))
  assert.deepEqual(outcomes(state), ['upper'])
  const before = state.entryTiming
  assert.equal(input.setMinutes(history([bar(0), bar(0)])), false)
  assert.equal(state.entryTiming, before)
})

test('closed provider slots can decide a forming minute, while previews and receipt times cannot', () => {
  const q = M / 4
  const { state, input, push } = load([bar(0), empty(q), empty(2 * q), empty(3 * q), bar(M)], q, true)
  state.setRange(0, 3 * M)
  state.setEntryTiming(101, 99)
  const pending = state.getEntryTiming()
  assert.deepEqual(pending.cells.map(c => c.reason), ['forming', 'forming', 'forming'])
  assert.deepEqual(pending.cells.map(c => c.open), [100, 100, null])
  assert.equal(pending.cells[0].evidenceMs, M + q)
  assert.ok(input.previewQuote({ timestampMs: M + q, receivedMs: M + 2 * q, price: 98 }))
  state.setTimeframe(q)
  assert.ok(state.receiptTime)
  assert.deepEqual(state.getEntryTiming(), pending)
  push(bar(M + q, 101), M + 2 * q)
  assert.deepEqual(outcomes(state), ['upper', 'upper', 'unknown'])
  assert.equal(state.getEntryTiming().cells[0].resolutionMs, q)
  assert.equal(state.getRange().coverage.forming, 2)
  push(bar(M, 100, 99, 99), M + 2 * q)
  assert.deepEqual(outcomes(state), ['lower', 'ineligible', 'unknown'])
})

test('an order-only correction and recovery update results independently of the pin, breakout, range and viewport', () => {
  const replay = createReplay()
  const original = replay.snapshot()
  const state = new ChartState({ timeframeMs: M })
  const input = state.setSeries(SERIES)
  assert.ok(input.setHistory(original))
  state.setRange(TIE, FOCUS + M)
  state.setBreakout(100.6)
  state.inspect(FOCUS, 101, 99)
  state.pin()
  state.pan(40, 480)
  const { range, detail, viewport, breakout } = state
  state.setEntryTiming(101, 99)
  const initial = state.getEntryTiming()
  assert.equal(initial.cells[0].reason, 'same-slot')
  assert.equal(initial.cells[0].resolutionMs, S)
  assert.equal(initial.cells[1].outcome, 'upper')
  assert.equal(initial.cells[1].evidenceMs, FOCUS + 12 * S)
  assert.equal(state.viewport, viewport)
  input.push(replay.revise())
  const revised = state.entryTiming
  assert.equal(revised.cells[1].outcome, 'lower')
  assert.equal(revised.cells[1].evidenceMs, FOCUS + 6 * S)
  assert.equal(state.range, range)
  assert.equal(state.detail.seen, detail.seen)
  assert.deepEqual(state.breakout, breakout)
  assert.deepEqual(state.viewport, viewport)
  assert.equal(state.setSeries(SERIES).setHistory({ ...original, seq: 1 }), false)
  assert.equal(state.entryTiming, revised)
  assert.equal(state.range, range)
  assert.equal(state.detail.seen, detail.seen)
  assert.deepEqual(state.viewport, viewport)
  assert.ok(state.setSeries(SERIES).setHistory({ ...original, seq: 2 }))
  assert.deepEqual(state.getEntryTiming(), initial)
  state.clearEntryTiming()
  assert.equal(state.getEntryTiming(), null)
  assert.equal(state.range, range)
  assert.equal(state.detail.seen, detail.seen)
  assert.deepEqual(state.breakout, breakout)
  assert.deepEqual(state.viewport, viewport)
})

test('invalid levels preserve the last result, valid levels follow range edits and end with their range or series', () => {
  const { state, series, push } = load([bar(0), bar(M)])
  assert.throws(() => state.setEntryTiming(101, 99), RangeError)
  state.setRange(0, 2 * M)
  assert.deepEqual(state.defaultEntryLevels(), { upper: 100.01, lower: 99.99 })
  assert.throws(() => state.setEntryTiming(), RangeError)
  state.setEntryTiming(.1 + .2, .29)
  const original = state.entryTiming
  assert.equal(original.upper, .30)
  for (const args of [[NaN, 99], [101, Infinity], [101, null], [101, 99.001], [99, 99], [98, 99]]) {
    assert.throws(() => state.setEntryTiming(...args), RangeError)
    assert.equal(state.entryTiming, original)
  }
  state.setRange(0, M)
  assert.equal(state.getEntryTiming().cells.length, 1)
  state.clearRange()
  assert.equal(state.getEntryTiming(), null)
  state.setRange(0, 2 * M)
  state.setEntryTiming(101, 99)
  push(bar(1440 * M), 1441 * M)
  assert.equal(state.getEntryTiming().cells[0].reason, 'expired')
  push(bar(1441 * M), 1442 * M)
  assert.equal(state.getEntryTiming(), null)
  state.setRange(2 * M, 3 * M)
  assert.equal(state.defaultEntryLevels(), null)
  state.setEntryTiming(101, 99)
  state.setSeries({ ...series, symbol: 'OTHER' })
  assert.equal(state.getEntryTiming(), null)
})
