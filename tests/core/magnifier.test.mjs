import assert from 'node:assert/strict'
import test from 'node:test'
import { ChartState } from '../../dist/core/index.js'
import { createReplay } from '../fixtures/history.mjs'
import { MINUTE as M, SECOND as S, SERIES } from '../fixtures/minutes.mjs'

const parent = 15 * M
const at = minute => Date.UTC(2026, 0, 12, 10, minute)
const flat = (startMs, price = 100) => ({ startMs, open: price, high: price, low: price, close: price, volume: 1 })
const missing = startMs => ({ startMs, missing: true })
const empty = startMs => ({ startMs, empty: true })
const history = (bars, stale = false) => ({ symbol: SERIES.symbol, bars, stale })
const marked = (view, flag) => view.minutes.filter(m => m[flag]).map(m => m.startMs)

function load(slots, baseMs = S, quoteStream = false) {
  const state = new ChartState({ timeframeMs: parent, quoteStream })
  const input = state.setSeries({ ...SERIES, baseMs })
  const snapshot = { symbol: SERIES.symbol, epoch: 'A', seq: 0, fromMs: 0, closedBeforeMs: slots.length * baseMs, slots }
  assert.ok(input.setHistory(snapshot))
  let seq = 0
  const push = slot => input.push({ ...snapshot, seq: ++seq, slot })
  return { state, input, snapshot, push }
}

test('10:15 replay magnifies one closed candle into 15 published minutes, with no invented seconds', () => {
  const { slots } = createReplay({ fromMs: at(0) }).snapshot()
  const bars = Array.from({ length: 43 }, (_, i) => {
    const minute = slots.slice(i * 60, (i + 1) * 60)
    return {
      startMs: at(i), open: minute[0].open, close: minute.at(-1).close,
      high: Math.max(...minute.map(s => s.high)), low: Math.min(...minute.map(s => s.low)),
    }
  })
  const state = new ChartState({ timeframeMs: parent, quoteStream: true })
  const input = state.setSeries(SERIES)
  assert.ok(input.setMinutes(history(bars)))
  assert.equal(state.magnifyAt(at(15)).level, null)
  state.setRange(at(0), at(43))
  state.setBreakout(100.60)
  const view = state.magnifyAt(at(15))
  assert.deepEqual([view.startMs, view.endMs, view.previousMs, view.nextMs], [at(15), at(30), at(0), null])
  assert.deepEqual(view.bar, { open: 100.96, high: 100.97, low: 99.07, close: 99.17, volume: 0 })
  assert.deepEqual(marked(view, 'high'), [at(15)])
  assert.deepEqual(marked(view, 'low'), [at(29)])
  assert.equal(view.minutes.length, 15)
  for (const [i, minute] of view.minutes.entries()) {
    const { startMs, ...bar } = bars[i + 15]
    assert.equal(minute.startMs, startMs)
    assert.deepEqual(minute.bar, { ...bar, volume: 0 })
    assert.equal(minute.source, 'history')
    assert.equal(minute.kind, 'complete')
    assert.equal(minute.seconds, null)
    assert.equal(state.recordedSecondsAt(startMs), null)
  }
  assert.deepEqual(view.level, {
    price: 100.60, direction: 'up', reached: 7, closedBeyond: 3, unknownReach: 0, unknownClose: 0,
  })
  assert.equal(state.magnifyAt(at(0)).nextMs, at(15))
  for (const t of [at(-15), at(16), at(30), at(45), NaN, Infinity]) assert.equal(state.magnifyAt(t), null)
  assert.ok(input.previewQuote({ timestampMs: at(46), receivedMs: at(47), price: 200 }))
  assert.equal(state.magnifyAt(at(30)), null) // A preview cannot close a parent.
  for (const duration of [M, 5 * M, S, parent]) {
    state.setTimeframe(duration)
    assert.deepEqual(state.magnifyAt(at(15)), view)
  }
  state.setBreakout(100.60, 'down')
  assert.deepEqual(state.magnifyAt(at(15)).level, {
    price: 100.60, direction: 'down', reached: 15, closedBeyond: 12, unknownReach: 0, unknownClose: 0,
  })
})

test('5m detail uses its own UTC bounds, tied extremes, gaps and full-candle breakout counts', () => {
  const five = 5 * M
  const bars = Array.from({ length: 17 }, (_, i) => flat(at(i)))
  bars[4].high = 110
  bars[10].low = 90
  bars[5].high = bars[8].high = 102
  bars[8].close = 102
  bars[6].low = bars[9].low = 98
  const state = new ChartState({ timeframeMs: five })
  const input = state.setSeries(SERIES)
  assert.ok(input.setMinutes(history(bars.filter((_, i) => i !== 7))))
  state.setRange(at(5), at(6))
  state.setBreakout(101)
  const view = state.magnifyAt(at(5), five)
  assert.deepEqual([view.startMs, view.endMs, view.previousMs, view.nextMs], [at(5), at(10), at(0), at(10)])
  assert.deepEqual(view.bar, { open: 100, high: 102, low: 98, close: 100, volume: 0 })
  assert.deepEqual(view.minutes.map(m => m.startMs), [5, 6, 7, 8, 9].map(at))
  assert.equal(view.minutes[2].kind, 'missing')
  assert.deepEqual(marked(view, 'high'), [at(5), at(8)])
  assert.deepEqual(marked(view, 'low'), [at(6), at(9)])
  assert.deepEqual(view.level, {
    price: 101, direction: 'up', reached: 2, closedBeyond: 1, unknownReach: 1, unknownClose: 1,
  })
  assert.equal(state.magnifyAt(at(0), five).previousMs, null)
  assert.equal(state.magnifyAt(at(10), five).nextMs, null)
  assert.equal(state.magnifyAt(at(15), five), null) // Forming.
  assert.equal(state.magnifyAt(at(6), five), null) // Misaligned.
  assert.equal(state.magnifyAt(at(5)), null) // The original one-argument read stays 15m.
  for (const duration of [S, M, 30 * M, parent, five]) {
    state.setTimeframe(duration)
    assert.equal(state.canMagnify, duration === five || duration === parent)
    assert.deepEqual(state.magnifyAt(at(5), five), view)
    if (!state.canMagnify) assert.equal(state.magnifyAt(at(0), duration), null)
  }
})

test('a closed 5m candle has its own recorded seconds while the surrounding 15m candle forms', () => {
  const five = 5 * M
  const slots = Array.from({ length: 301 }, (_, i) => flat(i * S))
  slots[299].high = 101
  slots[300].high = 102
  const { state, snapshot, push } = load(slots)
  state.setTimeframe(five)
  assert.equal(state.magnifyAt(0), null)
  const view = state.magnifyAt(0, five)
  assert.equal(view.nextMs, null)
  assert.equal(view.bar.high, 101)
  assert.deepEqual(marked(view, 'high'), [4 * M])
  assert.equal(view.minutes[4].seconds.priced, 60)
  assert.deepEqual(state.recordedSecondsAt(4 * M), slots.slice(240, 300))
  push(flat(0, 103))
  const corrected = state.magnifyAt(0, five)
  assert.deepEqual(marked(corrected, 'high'), [0])
  const recovery = state.setSeries(SERIES)
  assert.equal(recovery.setHistory({ ...snapshot, seq: 2, fromMs: S, slots: slots.slice(1) }), false)
  assert.deepEqual(state.magnifyAt(0, five), corrected)
})

test('mark every repeated extreme, leave a gap in place and refresh only from accepted history', () => {
  const bars = Array.from({ length: 15 }, (_, i) => flat(i * M))
  for (const i of [1, 4, 8]) bars[i].high = 102
  for (const i of [1, 8, 13]) bars[i].low = 98
  const state = new ChartState({ timeframeMs: parent })
  const input = state.setSeries(SERIES)
  assert.ok(input.setMinutes(history(bars.filter((_, i) => i !== 6), true)))
  state.setRange(0, M) // The line applies to the entire inspected candle.
  state.setBreakout(100)
  const view = state.magnifyAt(0)
  assert.deepEqual(marked(view, 'high'), [M, 4 * M, 8 * M])
  assert.deepEqual(marked(view, 'low'), [M, 8 * M, 13 * M])
  assert.equal(view.minutes.length, 15)
  const gap = view.minutes[6]
  assert.deepEqual([gap.startMs, gap.kind, gap.source, gap.bar, gap.high, gap.low], [6 * M, 'missing', 'none', null, false, false])
  assert.equal(view.minutes[7].startMs, 7 * M)
  assert.ok(view.minutes[7].stale)
  assert.deepEqual(view.level, {
    price: 100, direction: 'up', reached: 14, closedBeyond: 0, unknownReach: 1, unknownClose: 1,
  })
  assert.equal(input.setMinutes(history([...bars, bars[0]])), false)
  assert.deepEqual(state.magnifyAt(0), view)
  bars[6].high = 103
  assert.ok(input.setMinutes(history(bars)))
  const repaired = state.magnifyAt(0)
  assert.deepEqual(marked(repaired, 'high'), [6 * M])
  assert.equal(repaired.minutes[6].kind, 'complete')
  assert.equal(repaired.minutes[7].stale, false)
  assert.equal(repaired.level.unknownReach, 0)
  assert.equal(view.minutes[6].bar, null)
})

test('sparse seconds are separate from published OHLC, with explicit gaps, empties and provisional endpoints', () => {
  const slots = Array.from({ length: 900 }, (_, i) => flat(i * S))
  for (const i of [0, 59, 60, 119]) slots[i] = missing(i * S)
  slots[10] = empty(10 * S)
  slots[12] = flat(12 * S, 140)
  for (let i = 120; i < 180; i++) slots[i] = empty(i * S)
  for (let i = 180; i < 240; i++) slots[i] = missing(i * S)
  const { state, input, push } = load(slots, S, true)
  assert.ok(input.setMinutes(history([flat(0, 110)])))
  state.setRange(0, parent)
  state.setBreakout(110)
  const view = state.magnifyAt(0)
  const [published, sparse, verified, gap] = view.minutes
  assert.equal(view.bar.high, 110)
  assert.deepEqual([published.source, published.kind, published.bar.high], ['history', 'complete', 110])
  assert.deepEqual(published.seconds, { priced: 57, missing: 2, empty: 1, pending: 0, expired: 0 })
  assert.deepEqual([sparse.source, sparse.kind, sparse.provisionalOpen, sparse.provisionalClose], ['live', 'partial', true, true])
  assert.equal(verified.kind, 'empty')
  assert.equal(gap.kind, 'missing')
  assert.equal(state.recordedSecondsAt(2 * M), null)
  assert.equal(state.recordedSecondsAt(3 * M), null)
  assert.equal(state.recordedSecondsAt(S), null)
  const seconds = state.recordedSecondsAt(0)
  assert.deepEqual(seconds, slots.slice(0, 60))
  assert.deepEqual(view.level, {
    price: 110, direction: 'up', reached: 1, closedBeyond: 0, unknownReach: 2, unknownClose: 2,
  })
  seconds[12].high = published.bar.high = published.seconds.priced = view.bar.high = -1
  assert.equal(state.recordedSecondsAt(0)[12].high, 140)
  assert.equal(state.magnifyAt(0).minutes[0].seconds.priced, 57)
  assert.equal(state.magnifyAt(0).minutes[0].bar.high, 110)
  assert.equal(state.magnifyAt(0).bar.high, 110)
  push(flat(M + 3 * S, 111)) // A partial high proves a reach but not a close.
  assert.deepEqual(state.magnifyAt(0).level, {
    price: 110, direction: 'up', reached: 2, closedBeyond: 0, unknownReach: 1, unknownClose: 2,
  })
  push(empty(0))
  push(empty(59 * S))
  const corrected = state.magnifyAt(0).minutes[0]
  assert.deepEqual([corrected.source, corrected.bar.high, corrected.kind], ['live', 140, 'complete'])
  assert.deepEqual(corrected.seconds, { priced: 57, missing: 0, empty: 3, pending: 0, expired: 0 })
  assert.ok(!corrected.provisionalOpen && !corrected.provisionalClose)
})

test('only a flagged partial start hides the magnified open until the published minute arrives', () => {
  const slots = Array.from({ length: 900 }, (_, i) => missing(i * S))
  slots[25] = { ...flat(25 * S, 102), partialStart: true }
  slots[85] = flat(85 * S, 103)
  const { state, input } = load(slots, S, true)
  const [partial, sparse] = state.magnifyAt(0).minutes
  assert.equal(partial.partialStart, true)
  assert.equal(partial.bar.open, 102)
  assert.ok(partial.provisionalOpen && sparse.provisionalOpen)
  assert.equal(sparse.partialStart, undefined)

  assert.ok(input.setMinutes(history([flat(0, 98)])))
  const [published] = state.magnifyAt(0).minutes
  assert.equal(published.partialStart, undefined)
  assert.equal(published.provisionalOpen, false)
  assert.equal(published.bar.open, 98)
  assert.deepEqual(state.recordedSecondsAt(0)[25], slots[25])
})

test('published OHLC cannot close pending seconds, and a preview in a gap leaves accepted detail alone', () => {
  const { state, input, snapshot } = load([flat(0), empty(S)], S, true)
  assert.ok(input.setMinutes(history([flat(0, 101), flat(14 * M, 102)])))
  const view = state.magnifyAt(0)
  const first = view.minutes[0]
  assert.equal(first.source, 'history')
  assert.deepEqual(first.seconds, { priced: 1, missing: 0, empty: 1, pending: 58, expired: 0 })
  const slots = state.recordedSecondsAt(0)
  assert.deepEqual(slots.slice(0, 2), [flat(0), empty(S)])
  assert.deepEqual(slots.slice(2), Array.from({ length: 58 }, (_, i) => ({ startMs: (i + 2) * S, pending: true })))
  assert.ok(input.previewQuote({ timestampMs: 3 * M, receivedMs: 4 * M, price: 200 }))
  assert.ok(state.candleAt(0).forming)
  assert.deepEqual(state.magnifyAt(0), view)
  assert.deepEqual(state.recordedSecondsAt(0), slots)
  input.push({ ...snapshot, seq: 1, slot: flat(3 * S), closedBeforeMs: 4 * S })
  assert.deepEqual(state.recordedSecondsAt(0)[2], missing(2 * S))
  assert.deepEqual(state.magnifyAt(0).minutes[0].seconds, { priced: 2, missing: 1, empty: 1, pending: 56, expired: 0 })
})

test('a rolling cutoff distinguishes expired seconds from those before subscription', () => {
  const state = new ChartState({ timeframeMs: parent })
  const input = state.setSeries(SERIES)
  const slots = Array.from({ length: 897 }, (_, i) => flat((i + 3) * S))
  const cursor = { symbol: SERIES.symbol, epoch: 'A', seq: 0, closedBeforeMs: parent }
  assert.ok(input.setHistory({ ...cursor, fromMs: 3 * S, slots }))
  assert.deepEqual(state.magnifyAt(0).minutes[0].seconds, { priced: 57, missing: 3, empty: 0, pending: 0, expired: 0 })
  const closedBeforeMs = 86_400_000 + 6 * S
  input.push({ ...cursor, seq: 1, closedBeforeMs, slot: flat(closedBeforeMs - S) })
  assert.deepEqual(state.magnifyAt(0).minutes[0].seconds, { priced: 54, missing: 3, empty: 0, pending: 0, expired: 3 })
  assert.deepEqual(state.recordedSecondsAt(0).slice(0, 7), [
    missing(0), missing(S), missing(2 * S),
    ...[3, 4, 5].map(i => ({ startMs: i * S, expired: true })), flat(6 * S),
  ])
})

test('corrections and recovery can move a high without changing the parent or disturbing a separate pin', () => {
  const slots = Array.from({ length: 900 }, (_, i) => flat(i * S))
  slots[60].high = slots[120].high = 101
  const { state, snapshot, push } = load(slots)
  state.setTimeframe(M)
  state.inspect(4 * M, 101, 99)
  state.pin()
  state.setRange(0, parent)
  state.setTimeframe(parent)
  state.pan(40, 500)
  const { viewport, detail, range } = state
  const before = state.magnifyAt(0)
  assert.deepEqual(marked(before, 'high'), [M, 2 * M])
  assert.equal(state.viewport, viewport)
  assert.equal(state.detail, detail)
  assert.equal(state.range, range)
  push(flat(M))
  const updated = state.magnifyAt(0)
  assert.deepEqual(updated.bar, before.bar)
  assert.deepEqual(marked(updated, 'high'), [2 * M])
  const rejected = state.setSeries(SERIES)
  assert.equal(rejected.setHistory({ ...snapshot, seq: 2, fromMs: S, slots: slots.slice(1) }), false)
  assert.deepEqual(state.magnifyAt(0), updated)
  assert.equal(state.detail, detail)
  assert.deepEqual(state.viewport, viewport)
  slots[60].high = slots[120].high = 100
  slots[300].high = 101
  assert.ok(state.setSeries(SERIES).setHistory({ ...snapshot, seq: 2 }))
  const recovered = state.magnifyAt(0)
  assert.deepEqual(recovered.bar, before.bar)
  assert.deepEqual(marked(recovered, 'high'), [5 * M])
  assert.equal(state.detail.seen, detail.seen)
  assert.deepEqual(state.viewport, viewport)
  assert.deepEqual([state.range.startMs, state.range.endMs], [0, parent])
  state.destroy()
  assert.equal(state.magnifyAt(0), null)
  assert.equal(state.recordedSecondsAt(0), null)
})

test('a coarser source cannot supply seconds or fabricate a one-minute breakdown', () => {
  const { state } = load(Array.from({ length: 30 }, (_, i) => flat(i * 30 * S)), 30 * S)
  assert.equal(state.magnifyAt(0).minutes[0].seconds, null)
  assert.equal(state.recordedSecondsAt(0), null)
  const coarse = load([flat(0), flat(5 * M), flat(10 * M)], 5 * M)
  assert.equal(coarse.state.magnifyAt(0), null)
  coarse.state.setTimeframe(5 * M)
  assert.equal(coarse.state.canMagnify, false)
  assert.equal(coarse.state.magnifyAt(0, 5 * M), null)
})
