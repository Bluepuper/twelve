import assert from 'node:assert/strict'
import test from 'node:test'
import { ChartState, priceRange } from '../../dist/core/index.js'
import { createReplay } from '../fixtures/history.mjs'
import { MINUTE as M, SECOND as S, SERIES } from '../fixtures/minutes.mjs'

const at = minute => Date.UTC(2026, 0, 12, 10, minute)
const flat = (startMs, price) => ({ startMs, open: price, high: price, low: price, close: price, volume: 1 })
const missing = startMs => ({ startMs, missing: true })
const empty = startMs => ({ startMs, empty: true })
const history = bars => ({ symbol: SERIES.symbol, bars, stale: false })
const counts = ({ approaches, confirmed, held }) => [approaches, confirmed, held]

function replayMinutes() {
  const { slots } = createReplay().snapshot()
  const bars = []
  for (let i = 0; i < slots.length; i += M / S) {
    const group = slots.slice(i, i + M / S)
    bars.push({
      startMs: group[0].startMs, open: group[0].open, close: group.at(-1).close,
      high: Math.max(...group.map(s => s.high)), low: Math.min(...group.map(s => s.low)),
    })
  }
  return bars
}

function live(slots, baseMs = M, quoteStream = false) {
  const state = new ChartState({ timeframeMs: M, quoteStream })
  const series = { ...SERIES, baseMs }
  const input = state.setSeries(series)
  const snapshot = { symbol: series.symbol, epoch: 'A', seq: 0, slots, fromMs: 0, closedBeforeMs: slots.length * baseMs }
  assert.ok(input.setHistory(snapshot))
  let seq = 0
  const push = (slot, closedBeforeMs = snapshot.closedBeforeMs) => input.push({ ...snapshot, seq: ++seq, slot, closedBeforeMs })
  return { state, input, push, series, snapshot }
}

test('published replay alone proves six approaches, two confirmations and one hold at 100.60', () => {
  const state = new ChartState({ timeframeMs: M })
  assert.ok(state.setSeries(SERIES).setMinutes(history(replayMinutes())))
  assert.equal(state.frontierMs, null)
  state.setRange(at(0), at(43))
  state.setBreakout(100.60)
  const original = state.getBreakout()
  assert.deepEqual(counts(original), [6, 2, 1])
  assert.equal(original.unknownMinutes, 0)
  assert.deepEqual(original.attempts, [13, 22, 24, 25, 41, 42].map((m, i) => ({
    startMs: at(m), confirmed: i < 2, outcome: i === 0 ? 'held' : i === 1 ? 'failed' : 'unconfirmed',
  })))
  assert.equal(state.breakoutSelectionMs, at(13))
  state.selectBreakout(at(22))
  for (const timeframe of [5 * M, 15 * M, S, M]) {
    state.setTimeframe(timeframe)
    assert.deepEqual(state.getBreakout(), original)
    assert.equal(state.breakoutSelectionMs, at(22))
  }
  original.attempts[0].outcome = 'failed'
  original.attempts.length = 1
  assert.equal(state.getBreakout().attempts.length, 6)
  assert.equal(state.getBreakout().attempts[0].outcome, 'held')
  state.setBreakout(100.60, 'down')
  assert.deepEqual(counts(state.getBreakout()), [4, 2, 2])
  assert.deepEqual(state.getBreakout().attempts.map(a => a.startMs), [15, 16, 17, 23].map(at))
})

test('range cutoffs use exactly one preceding close and never borrow later evidence', () => {
  const state = new ChartState({ timeframeMs: 15 * M })
  const input = state.setSeries(SERIES)
  const bars = replayMinutes()
  assert.ok(input.setMinutes(history(bars)))
  state.setRange(at(13), at(15))
  state.setBreakout(100.60)
  assert.deepEqual(state.getBreakout().attempts, [{ startMs: at(13), confirmed: true, outcome: 'pending' }])
  state.setRange(at(13), at(16))
  assert.equal(state.getBreakout().attempts[0].outcome, 'held')
  state.setRange(at(14), at(17))
  assert.equal(state.getBreakout().approaches, 0)
  state.setRange(at(22), at(23))
  assert.equal(state.getBreakout().attempts[0].outcome, 'pending')
  state.setRange(at(22), at(24))
  assert.equal(state.getBreakout().attempts[0].outcome, 'failed')
  state.setRange(at(13), at(16))
  assert.ok(input.setMinutes(history(bars.filter(b => b.startMs !== at(14)))))
  assert.equal(state.getBreakout().attempts[0].outcome, 'unknown')
  assert.equal(state.getBreakout().unknownMinutes, 1) // 10:15 reached, but its preceding close is unavailable.
  assert.ok(input.setMinutes(history(bars)))
  assert.deepEqual(counts(state.getBreakout()), [1, 1, 1])
})

test('touch is inclusive in either direction, but previous, confirming and holding closes are strict', () => {
  for (const direction of ['up', 'down']) {
    const side = direction === 'up' ? 1 : -1
    const slots = [0, 1, -1, 0, -1, 1, 1, 0].map((n, i) => flat(i * M, 100 + n * side))
    const { state, push } = live(slots)
    state.setRange(M, 8 * M)
    state.setBreakout(100, direction)
    assert.deepEqual(state.getBreakout().attempts, [
      { startMs: 3 * M, confirmed: false, outcome: 'unconfirmed' },
      { startMs: 5 * M, confirmed: true, outcome: 'failed' },
    ])
    push(missing(6 * M))
    assert.equal(state.getBreakout().attempts[1].outcome, 'failed') // Last close still disproves the hold.
    push(flat(7 * M, 100 + side))
    assert.equal(state.getBreakout().attempts[1].outcome, 'unknown')
    push(empty(6 * M))
    assert.equal(state.getBreakout().attempts[1].outcome, 'unknown')
    push(flat(6 * M, 100 + side))
    assert.deepEqual(counts(state.getBreakout()), [2, 1, 1])
  }
})

test('use one reconciled source per minute and never substitute a partial high for an unknown close', () => {
  const step = M / 2
  const slots = [flat(0, 99), empty(step), flat(M, 102), missing(M + step),
    missing(2 * M), flat(2 * M + step, 101), flat(3 * M, 101)]
  const { state, push, input } = live(slots, step, true)
  state.setRange(M, 4 * M)
  state.setBreakout(100)
  assert.deepEqual(state.getBreakout().attempts, [{ startMs: M, confirmed: null, outcome: 'unknown' }])
  assert.equal(state.getBreakout().unknownMinutes, 1)
  assert.ok(input.setMinutes(history([flat(M, 103)])))
  assert.deepEqual(counts(state.getBreakout()), [1, 1, 0])
  assert.equal(state.getBreakout().attempts[0].outcome, 'pending')
  push(flat(M, 98)) // Sparse overlapping quotes do not revise the published high or close.
  assert.equal(state.getBreakout().confirmed, 1)
  push(flat(3 * M + step, 101), 4 * M)
  assert.equal(state.getBreakout().held, 1)
  push(empty(M + step), 4 * M) // Complete live minute takes over.
  assert.deepEqual(state.getBreakout().attempts, [{ startMs: 2 * M, confirmed: true, outcome: 'pending' }])
  push(missing(M + step), 4 * M)
  assert.equal(state.getBreakout().held, 1)
})

test('context corrections, rejected reconnects and accepted recovery preserve pins, range and viewport', () => {
  const { state, push, series, snapshot } = live([99, 101, 102, 103].map((p, i) => flat(i * M, p)))
  state.setRange(M, 4 * M)
  state.inspect(2 * M, 104, 100)
  state.pin()
  state.pan(30, 400)
  const { range, viewport, detail } = state
  state.setBreakout(100)
  assert.equal(state.getBreakout().held, 1)
  assert.equal(state.viewport, viewport)
  push(flat(0, 100)) // Only the preceding minute changes.
  assert.equal(state.range, range)
  assert.equal(state.getBreakout().approaches, 0)
  const rejected = state.setSeries(series)
  const before = state.breakout
  assert.equal(rejected.setHistory({ ...snapshot, seq: 2, fromMs: M, slots: snapshot.slots.slice(1) }), false)
  assert.equal(state.breakout, before)
  assert.equal(state.detail, detail)
  assert.deepEqual(state.viewport, viewport)
  assert.ok(state.setSeries(series).setHistory({ ...snapshot, seq: 2 }))
  assert.equal(state.range, range)
  assert.equal(state.getBreakout().held, 1)
  assert.equal(state.detail.seen, detail.seen)
  assert.deepEqual(state.viewport, viewport)
  state.clearBreakout()
  assert.equal(state.getBreakout(), null)
  assert.equal(state.range, range)
  assert.equal(state.detail.seen, detail.seen)
})

test('a page ending exactly at the left edge supplies context without moving the view or expanding the range', () => {
  const state = new ChartState({ timeframeMs: M, onHistoryEdge() {} })
  const input = state.setSeries(SERIES)
  assert.ok(input.setMinutes(history([flat(0, 101), flat(M, 102), flat(2 * M, 103)])))
  state.setRange(0, 3 * M)
  state.setBreakout(100)
  assert.equal(state.getBreakout().unknownMinutes, 1)
  const { range, viewport } = state
  assert.equal(input.setMinutePage(0, history([flat(-M, 99)])), 'loaded')
  assert.deepEqual(counts(state.getBreakout()), [1, 1, 1])
  assert.equal(state.getBreakout().unknownMinutes, 0)
  assert.equal(state.viewport, viewport)
  assert.equal(state.range, range)
})

test('dragging to a fractional scale edge stays on a visible tick, while explicit levels remain unrestricted', () => {
  const { state } = live([flat(0, 100), flat(M, 100.32)])
  const prices = priceRange(100, 100.32, .01)
  state.setRange(0, 2 * M)
  state.setBreakout(100.07, 'down')
  for (const [pointer, expected] of [[prices.max, 100.34], [prices.min, 99.98], [110, 100.34], [100.153, 100.15]]) {
    state.dragBreakout(pointer, prices)
    assert.equal(state.breakout.level, expected)
    assert.equal(state.breakout.direction, 'down')
  }
  state.setBreakout(123456789012.34)
  assert.equal(state.breakout.level, 123456789012.34)
})

test('only valid ticks commit and the analysis ends with its range or series', () => {
  const { state, series, push } = live([flat(0, .29), flat(M, .30)])
  assert.throws(() => state.setBreakout(.30), RangeError)
  state.setRange(0, 2 * M)
  state.setBreakout(.10 + .20)
  const original = state.breakout
  assert.equal(original.level, .30)
  assert.equal(original.attempts[0].outcome, 'unconfirmed')
  for (const args of [[NaN], [Infinity], [null], [.305], [.30, 'sideways']]) {
    assert.throws(() => state.setBreakout(...args), RangeError)
    assert.equal(state.breakout, original)
  }
  state.clearRange()
  assert.equal(state.getBreakout(), null)
  state.setRange(0, 2 * M)
  state.setBreakout(.30)
  push(flat(1442 * M, .31), 1443 * M)
  assert.equal(state.range, null)
  assert.equal(state.getBreakout(), null)
  state.setRange(1442 * M, 1443 * M)
  state.setBreakout(.30)
  state.setSeries({ ...series, symbol: 'OTHER' })
  assert.equal(state.breakoutSelectionMs, null)
  assert.equal(state.getBreakout(), null)
})
