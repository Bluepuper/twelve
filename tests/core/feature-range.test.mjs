import assert from 'node:assert/strict'
import test from 'node:test'
import { ChartState } from '../../dist/core/index.js'
import { FOCUS, MINUTE as M, SECOND as S, SERIES, TIE } from '../../fixtures/minutes.mjs'
import { createReplay } from '../../server/replay.mjs'

const start = Date.UTC(2026, 0, 12, 9, 53)
const end = Date.UTC(2026, 0, 12, 10, 43)
const flat = (startMs, price) => ({ startMs, open: price, high: price, low: price, close: price, volume: 1 })
const closes = [100, 120, 90, 115, 120]
const minuteSeries = { ...SERIES, baseMs: M }
const snapshot = (slots, baseMs = M, fromMs = 0) => ({
  symbol: SERIES.symbol, epoch: 'A', seq: 0, fromMs, closedBeforeMs: fromMs + slots.length * baseMs, slots,
})
const five = () => snapshot(closes.map((price, index) => flat(index * M, price)))

test('fixed replay measures 50 UTC minutes and a second-level correction reverses only the pinned answer', () => {
  const replay = createReplay()
  const state = new ChartState({ timeframeMs: M })
  const input = state.setSeries(SERIES)
  assert.ok(input.setHistory(replay.snapshot()))
  state.setRange(start, end)
  const summary = state.getRange()
  assert.equal(summary.coverage.priced, 50)
  assert.equal(summary.coverage.expected, 50)
  assert.equal(summary.open, 100.30)
  assert.equal(summary.close, 100.30)
  assert.equal(summary.returnRatio, 0)
  assert.equal(summary.high.price, 101.40)
  assert.equal(summary.low.price, 98.60)
  assert.deepEqual(summary.volume, { unit: 'volume', value: 7320, minutes: 50, partial: false })
  assert.deepEqual(summary.drawdown.peak, { price: 100.96, timeMs: Date.UTC(2026, 0, 12, 10, 15) })
  assert.deepEqual(summary.drawdown.trough, { price: 99.15, timeMs: Date.UTC(2026, 0, 12, 10, 31) })
  assert.equal(summary.drawdown.ratio, 99.15 / 100.96 - 1)
  assert.equal(summary.drawdown.recovery, 'none')
  state.setTimeframe(15 * M)
  assert.deepEqual(state.getRange(), summary)
  state.setTimeframe(M)
  assert.equal(state.inspect(TIE, 101, 99).reason, 'same-slot')
  assert.equal(state.inspect(FOCUS, 101, 99).first, 'upper')
  state.pin()
  input.push(replay.revise())
  assert.equal(state.detail.seen.inspection.first, 'upper')
  assert.equal(state.detail.now.inspection.first, 'lower')
  assert.equal(state.candle.change.startMs, FOCUS + 6 * S)
  assert.equal(state.candle.change.before.low, 99.80)
  assert.equal(state.candle.change.after.low, 98.90)
  assert.equal(state.candle.change.parentUnchanged, true)
  assert.deepEqual(state.getRange(), summary)
})

test('changing a closed price from 90 to 96 changes drawdown from −25% to −20% and keeps UTC recovery', () => {
  const state = new ChartState({ timeframeMs: M })
  const input = state.setSeries(minuteSeries)
  const original = five()
  assert.ok(input.setHistory(original))
  state.setRange(0, 5 * M)
  const check = ratio => {
    const { drawdown } = state.getRange()
    assert.ok(Math.abs(drawdown.ratio - ratio) < 1e-12)
    assert.deepEqual(drawdown.peak, { timeMs: 2 * M, price: 120 })
    assert.equal(drawdown.trough.timeMs, 3 * M)
    assert.equal(drawdown.recovery, 'recovered')
    assert.equal(drawdown.recoveryMs, 5 * M)
    assert.equal(drawdown.durationMs, 3 * M)
  }
  check(-0.25)
  input.push({ ...original, seq: 1, slot: flat(2 * M, 96) })
  check(-0.20)
  assert.equal(state.candleAt(2 * M).change.via, 'stream')
})

const empty = startMs => ({ startMs, empty: true })
const missing = startMs => ({ startMs, missing: true })
const day = 1440 * M

function loaded(slots, { baseMs = M, ...options } = {}) {
  const state = new ChartState({ timeframeMs: M, ...options })
  const series = { ...SERIES, baseMs }
  const input = state.setSeries(series)
  const initial = snapshot(slots, baseMs)
  assert.ok(input.setHistory(initial))
  const push = (seq, slot, closedBeforeMs = initial.closedBeforeMs) => input.push({ ...initial, seq, slot, closedBeforeMs })
  return { state, input, initial, series, push }
}

test('47/50 with three interior gaps keeps exact endpoints. Endpoint backfill restores return', () => {
  const events = []
  const slots = Array.from({ length: 50 }, (_, i) => [8, 9, 31].includes(i) ? missing(i * M) : flat(i * M, 100 + i))
  const { state, push } = loaded(slots, { onRangeChange: (summary, reason) => events.push([summary, reason]) })
  state.setRange(50 * M, 0)
  const range = state.getRange()
  assert.equal(range.coverage.priced, 47)
  assert.equal(range.coverage.missing, 3)
  assert.equal(range.coverage.expected, 50)
  assert.deepEqual(range.gaps, [
    { kind: 'missing', startMs: 8 * M, endMs: 10 * M },
    { kind: 'missing', startMs: 31 * M, endMs: 32 * M },
  ])
  assert.equal(range.returnRatio, 149 / 100 - 1)
  assert.equal(range.drawdown.observed, true)
  assert.deepEqual(range.volume, { unit: 'volume', value: 47, minutes: 47, partial: true })
  events[0][0].volume.value = 0
  range.gaps.length = 0
  range.high.price = 0
  assert.equal(state.getRange().high.price, 149)
  assert.equal(state.getRange().volume.value, 47)
  assert.equal(state.getRange().gaps.length, 2)
  push(1, flat(8 * M, 108))
  push(2, missing(0))
  assert.equal(state.getRange().coverage.priced, 47)
  assert.equal(state.getRange().returnRatio, null)
  push(3, flat(0, 100))
  assert.equal(state.getRange().returnRatio, 149 / 100 - 1)
  assert.equal(state.candleAt(0).change.kind, 'backfill')
  push(4, missing(49 * M))
  assert.equal(state.getRange().returnRatio, null)
  push(5, flat(49 * M, 149))
  assert.equal(state.getRange().returnRatio, 149 / 100 - 1)
  const cached = state.range
  push(6, flat(50 * M, 150), 51 * M)
  assert.equal(state.range, cached)
  assert.deepEqual(events.map(([, reason]) => reason), ['set', ...Array(5).fill('update')])
})

test('finer gaps make only the affected open or close provisional. Verified empty edges are conclusive', () => {
  const step = M / 4
  const slots = [
    missing(0), flat(step, 100), flat(2 * step, 99), empty(3 * step),
    empty(M), flat(M + step, 110), missing(M + 2 * step), flat(M + 3 * step, 100),
    flat(2 * M, 70), missing(2 * M + step), empty(2 * M + 2 * step), empty(2 * M + 3 * step),
  ]
  const { state, push } = loaded(slots, { baseMs: step })
  state.setRange(0, 3 * M)
  const partial = state.getRange()
  assert.equal(partial.coverage.partial, 3)
  assert.equal(partial.coverage.priced, 3)
  assert.equal(partial.drawdown.ratio, 0) // The 70 is observed, but could be followed by a missing close.
  assert.deepEqual(partial.high, { timeMs: M + step, price: 110 })
  assert.deepEqual(partial.low, { timeMs: 2 * M, price: 70 })
  assert.equal(partial.open, null)
  assert.equal(partial.close, null)
  push(1, empty(0))
  assert.equal(state.getRange().open, 100)
  assert.equal(state.getRange().returnRatio, null)
  push(2, empty(2 * M + step))
  const fixed = state.getRange()
  assert.equal(fixed.returnRatio, 70 / 100 - 1)
  assert.equal(fixed.drawdown.ratio, 70 / 100 - 1)
  assert.equal(fixed.drawdown.observed, true)
  assert.equal(fixed.drawdown.peak.timeMs, 2 * M)
  assert.equal(fixed.volume.partial, true)
  assert.equal(fixed.volume.value, 5)
  push(3, empty(M + 2 * step))
  assert.equal(state.getRange().volume.partial, false)
  assert.equal(state.getRange().drawdown.observed, false)
})

test('drawdown uses preceding positive peaks, earliest ties, and UTC recovery across known empties', () => {
  function result(prices) {
    const rows = prices.map((p, i) => typeof p === 'number' ? flat(i * M, p) : p(i * M))
    const { state } = loaded(rows)
    state.setRange(0, prices.length * M)
    return state.getRange()
  }
  for (const prices of [[7], [-2, -1, 0, 10], [0, 0], [empty, 9]]) assert.equal(result(prices).drawdown, null)
  for (const prices of [[5, 7], [7, 7]]) {
    assert.deepEqual(result(prices).drawdown, {
      ratio: 0, peak: null, trough: null, observed: false, recovery: 'not-needed', recoveryMs: null, durationMs: null,
    })
  }
  assert.equal(result([0, 7]).returnRatio, null)
  const tied = result([0.4, 0.4, 0.3, 0.3, 1, 0.75])
  assert.equal(tied.drawdown.peak.timeMs, M)
  assert.equal(tied.drawdown.trough.timeMs, 3 * M)
  assert.equal(tied.drawdown.durationMs, 4 * M)
  assert.equal(tied.low.timeMs, 2 * M)
  assert.equal(result([10, 5, -1]).drawdown.peak.timeMs, 2 * M)
  const verified = result([10, 5, empty, 10])
  assert.equal(verified.drawdown.durationMs, 3 * M)
  assert.equal(verified.drawdown.observed, false)
  assert.deepEqual(verified.volume, { unit: 'volume', value: 3, minutes: 4, partial: false })
  assert.equal(result([10, 5, empty]).drawdown.recovery, 'none')
  for (const prices of [[10, 5, missing], [10, 5, missing, 10]]) {
    const loss = result(prices).drawdown
    assert.equal(loss.recovery, 'unknown')
    assert.equal(loss.durationMs, null)
    assert.equal(loss.recoveryMs, null)
  }
  assert.equal(result([10, missing, 5, 10, missing]).drawdown.recoveryMs, 4 * M)
})

test('a forming minute stays out of the fixed measurement until closure even on a larger timeframe', () => {
  const { state, push } = loaded([flat(0, 100), flat(M / 2, 105), flat(M, 99)], { baseMs: M / 2 })
  state.setRange(0, 2 * M)
  assert.equal(state.candleAt(M).forming, true)
  assert.equal(state.candleAt(M).bar.open, 99)
  assert.equal(state.getRange().coverage.forming, 1)
  assert.equal(state.getRange().coverage.priced, 1)
  assert.equal(state.getRange().returnRatio, null)
  assert.equal(state.getRange().volume.value, 2)
  assert.equal(state.getRange().low.price, 100)
  state.setTimeframe(5 * M)
  push(1, flat(1.5 * M, 96), 2 * M)
  assert.equal(state.getRange().returnRatio, 96 / 100 - 1)
  assert.equal(state.candleAt(0).forming, true)
  assert.equal(state.candleAt(0).change, null)
})

test('draft cancellation, navigation, same-series rebind, timeframe and candle pin leave the exact interval fixed', () => {
  const reasons = []
  const rows = Array.from({ length: 90 }, (_, i) => flat(i * M, 100 + i))
  rows[3] = missing(3 * M)
  const { state, initial, series } = loaded(rows, { onRangeChange: (_, reason) => reasons.push(reason) })
  state.setRange(2 * M, 13 * M)
  state.setRangeDraft(4 * M)
  state.setRangeDraft(null)
  const saved = state.getRange()
  for (const [a, b] of [[0, 0], [1, M], [0, NaN], [0, day + M], [day, day + M], [-M, 0]]) {
    assert.throws(() => state.setRange(a, b), RangeError)
    assert.deepEqual(state.getRange(), saved)
  }
  state.setTimeframe(15 * M)
  state.selectCandle(0)
  assert.equal(state.candle.forming, false)
  assert.equal(state.candle.coverage.priced, 14)
  assert.equal(state.candle.coverage.expected, 15)
  assert.equal(state.candle.coverage.missing, 1)
  state.setTimeframe(M)
  state.selectCandle(3 * M)
  assert.equal(state.candle.bar, null)
  assert.equal(state.candle.coverage.missing, 1)
  assert.equal(state.canPin, false)
  state.inspect(4 * M, 106, 102)
  state.pin()
  state.setTimeframe(5 * M)
  state.pan(80, 800)
  state.zoom(120, 120, .5, 800)
  state.locate(2 * M)
  assert.equal(state.viewport.following, false)
  assert.ok(state.setSeries(series).setHistory(initial))
  assert.equal(state.candle.endMs, 5 * M)
  assert.equal(state.candle.startMs, 4 * M)
  assert.deepEqual(state.getRange(), saved)
  state.clearRange()
  assert.ok(state.detail.seen)
  state.setRange(0, M)
  state.clearPin()
  assert.equal(state.getRange().endMs, M)
  state.setRangeDraft(M)
  state.setSeries({ ...series, symbol: 'OTHER' })
  assert.equal(state.rangeDraftMs, null)
  assert.equal(state.candle, null)
  assert.equal(state.getRange(), null)
  assert.deepEqual(reasons, ['set', 'clear', 'set', 'series'])
})

test('malformed JSON slot times never reach pre-commit arithmetic, and duplicate sequences are ignored first', () => {
  for (const operation of ['push', 'snapshot']) {
    let resyncs = 0
    const { state, series, initial, input, push } = loaded(five().slots, { onResync: () => resyncs++ })
    state.setRange(0, 5 * M)
    state.inspect(0, 101, 99)
    state.pin()
    const { range, detail, viewport, candle } = state
    const malformed = { startMs: { toString: null }, empty: true }
    push(0, malformed)
    assert.equal(resyncs, 0)
    assert.equal(state.status.state, 'live')
    if (operation === 'push') push(1, malformed)
    else {
      const handle = state.setSeries(series)
      assert.equal(handle.setHistory({ ...initial, seq: 1, slots: [malformed, ...initial.slots.slice(1)] }), false)
    }
    input.disconnected()
    assert.equal(resyncs, 1)
    assert.equal(state.status.state, 'stale')
    assert.equal(state.range, range)
    assert.equal(state.detail, detail)
    assert.equal(state.candle, candle)
    assert.equal(state.viewport, viewport)
  }
})

const history = (bars, stale = false) => ({ symbol: SERIES.symbol, bars, stale })
const row = (startMs, price) => ({ startMs, open: price, high: price, low: price, close: price })

test('history retention retires whole minutes at a sub-minute cutoff or when replacement history starts later', () => {
  for (const source of ['stream', 'history']) {
    const state = new ChartState({ timeframeMs: M })
    const input = state.setSeries(SERIES)
    const rows = [row(0, 100), row(M, 101), row(2 * M, 102)]
    assert.ok(input.setMinutes(history(rows)))
    state.setRange(0, 3 * M)
    if (source === 'stream') assert.ok(input.setHistory(snapshot([flat(day, 100)], S, day)))
    else assert.ok(input.setMinutes(history([...rows.slice(1), row(3 * M, 103)])))
    assert.equal(state.firstMs, M)
    const remaining = state.getRange()
    assert.deepEqual(remaining.gaps, [{ kind: 'expired', startMs: 0, endMs: M }])
    assert.equal(remaining.coverage.expired, 1)
    assert.equal(remaining.coverage.priced, 2)
    assert.equal(remaining.open, null)
    assert.equal(remaining.returnRatio, null)
    assert.equal(state.candleAt(M).change, null)
  }
})

test('retained live tail stays partial, expires by UTC time, then clears with notice and cannot resurrect changes', () => {
  const reasons = []
  const slots = [flat(0, 100), flat(M / 2, 105), flat(M, 115), flat(1.5 * M, 110)]
  const { state, push } = loaded(slots, { baseMs: M / 2, onRangeChange: (_, reason) => reasons.push(reason) })
  state.setRange(0, 2 * M)
  push(1, flat(0, 130))
  assert.equal(state.getRange().high.price, 130)
  assert.equal(state.candleAt(0).change.kind, 'correction')
  push(2, flat(day, 300), day + M / 2)
  assert.equal(state.candleAt(0).change, null)
  const range = state.getRange()
  assert.equal(range.startMs, 0)
  assert.equal(range.coverage.partial, 1)
  assert.equal(range.coverage.priced, 2)
  assert.equal(range.open, null)
  assert.equal(range.high.price, 115)
  assert.equal(range.returnRatio, null)
  assert.deepEqual(range.gaps[0], { kind: 'expired', startMs: 0, endMs: M / 2 })
  push(3, flat(day + M / 2, 310), day + M)
  assert.deepEqual(state.getRange().gaps, [{ kind: 'expired', startMs: 0, endMs: M }])
  push(4, flat(0, 400), day + M)
  assert.equal(state.candleAt(0), null)
  assert.equal(state.getRange().high.price, 115)
  push(5, flat(day + 1.5 * M, 350), day + 2 * M)
  assert.equal(state.getRange(), null)
  assert.equal(reasons.filter(reason => reason === 'expired').length, 1)
})

test('history before a quote refreshes independently, keeps freshness, and yields each minute once to live prices', () => {
  const statuses = []
  const state = new ChartState({ timeframeMs: M, quoteStream: true, onStatus: s => statuses.push(s.newGap ?? s.state) })
  const input = state.setSeries(minuteSeries)
  const rows = [row(0, 100), row(M, 160), row(2 * M, 110)]
  assert.ok(input.setMinutes(history(rows, true)))
  state.setRange(0, 3 * M)
  state.selectCandle(M)
  assert.equal(state.candle.stale, true)
  assert.equal(state.candle.source, 'history')
  assert.equal(state.candle.change, null)
  assert.equal(state.candle.volume.value, null)
  assert.equal(state.getRange().stale, true)
  assert.equal(state.getRange().returnRatio, 110 / 100 - 1)
  assert.equal(state.getRange().coverage.history, 3)
  assert.equal(state.getRange().volume.value, null)
  assert.equal(state.frontierMs, null)
  assert.ok(input.setMinutes(history(rows)))
  assert.equal(state.candle.change, null)
  assert.equal(state.candle.stale, false)
  assert.equal(state.getRange().stale, false)
  const refreshed = [rows[0], row(M, 120), rows[2]]
  assert.ok(input.setMinutes(history(refreshed)))
  assert.deepEqual(state.getRange().high, { price: 120, timeMs: M })
  const change = state.candle.change
  assert.equal(change.kind, 'history-refresh')
  assert.equal(change.via, 'history')
  assert.equal(change.before.high, 160)
  assert.equal(change.after.high, 120)
  assert.equal(change.after.volume, null)
  assert.ok(input.setMinutes(history(refreshed.toReversed())))
  assert.deepEqual(state.candle.change, change)
  assert.equal(input.setMinutes(history([row(0, 90)])), false)
  assert.equal(state.frontierMs, null)
  assert.deepEqual(statuses, ['loading'])

  const live = snapshot([missing(M), flat(2 * M, 109)], M, M)
  assert.ok(input.setHistory(live))
  assert.equal(state.candleAt(2 * M).change.kind, 'source-change')
  assert.deepEqual(state.getRange().volume, { unit: 'quotes', minutes: 1, value: 1, partial: true })
  assert.equal(state.getRange().drawdown.observed, true)
  assert.equal(state.getRange().returnRatio, 109 / 100 - 1)
  input.push({ ...live, seq: 1, slot: { ...flat(M, 105), volume: 7 } })
  assert.equal(state.candle.change.kind, 'source-change')
  assert.equal(state.candle.change.before.close, 120)
  assert.equal(state.candle.change.after.close, 105)
  assert.equal(state.candle.change.after.volume, 7)
  assert.equal(state.getRange().volume.value, 8)
  assert.equal(state.getRange().high.price, 109)
  assert.equal(state.getRange().coverage.live, 2)
  assert.equal(state.getRange().coverage.history, 1)
  assert.ok(input.setMinutes(history([rows[0], row(M, 200), rows[2]])))
  assert.equal(state.getRange().high.price, 109)
  assert.equal(state.candle.change.kind, 'source-change')
  state.setTimeframe(5 * M)
  assert.equal(state.candleAt(0).source, 'mixed')
  assert.equal(state.candleAt(0).volume.value, 8)
  assert.throws(() => state.inspect(0, 101, 99), /minute history/)
  assert.deepEqual(statuses, ['loading', 'live', [M, 2 * M]])
})

test('recovery rejects short and conflicting snapshots atomically, then publishes the revised drawdown exactly once', () => {
  const updates = []
  const { state, series, initial, push } = loaded(five().slots, {
    onRangeChange: (summary, reason) => updates.push([reason, summary?.drawdown?.ratio]),
  })
  state.setRange(0, 5 * M)
  state.inspect(2 * M, 100, 80)
  state.pin()
  state.pan(75, 600)
  const { viewport, range, detail } = state
  const slots = initial.slots.with(2, flat(2 * M, 96))
  for (const bad of [
    { ...initial, slots },
    { ...initial, closedBeforeMs: 6 * M, slots: [...slots, flat(5 * M, 101)] },
    { ...initial, seq: 1, fromMs: M, slots: slots.slice(1) },
  ]) {
    const rejected = state.setSeries(series)
    assert.equal(rejected.setHistory(bad), false)
    assert.equal(rejected.setHistory({ ...initial, slots, seq: 1 }), false)
    assert.equal(state.candle.change, null)
    assert.equal(state.range, range)
    assert.equal(state.detail, detail)
    assert.equal(state.viewport, viewport)
    assert.equal(state.status.state, 'stale')
  }
  push(1, flat(2 * M, 80))
  const full = { ...initial, seq: 1, slots: slots.toReversed() }
  assert.ok(state.setSeries(series).setHistory(full))
  assert.deepEqual(state.viewport, viewport)
  assert.equal(state.candle.change.kind, 'correction')
  assert.equal(state.candle.change.via, 'recovery')
  assert.equal(state.candle.change.before.close, 90)
  assert.equal(state.candle.change.after.close, 96)
  assert.equal(state.detail.seen.bar.close, 90)
  assert.equal(state.detail.now.bar.close, 96)
  assert.equal(state.getRange().drawdown.durationMs, 3 * M)
  const latest = state.candle.change
  assert.ok(state.setSeries(series).setHistory(full))
  assert.deepEqual(state.candle.change, latest)
  assert.deepEqual(updates, [['set', -0.25], ['update', 96 / 120 - 1]])
})

test('a same-cursor refresh accepts equivalent ticks regardless of slot order and cannot create revisions', () => {
  const { state, series, initial } = loaded([flat(0, 0.3), flat(M, 1)])
  const same = { ...initial, slots: [flat(M, 1), flat(0, 3 * 0.1)] }
  assert.ok(state.setSeries(series).setHistory(same))
  assert.equal(state.candleAt(0).change, null)
  assert.ok(state.setSeries(series).setHistory({ ...initial, epoch: 'next' }))
  assert.equal(state.candleAt(0).change, null)
})

test('simultaneous recovery edits use the earliest corrected source slot, with independent counts and parent comparison', () => {
  const rows = Array.from({ length: 15 }, (_, i) => flat(i * M, i === 5 ? 200 : 100 + i))
  const { state, series, initial } = loaded(rows)
  const slots = rows.with(2, flat(2 * M, 103)).with(3, flat(3 * M, 102)).with(5, flat(5 * M, 110))
  assert.ok(state.setSeries(series).setHistory({ ...initial, seq: 3, slots: slots.toReversed() }))
  assert.equal(state.candleAt(2 * M).change.count, 1)
  assert.equal(state.candleAt(3 * M).change.count, 1)
  state.setTimeframe(5 * M)
  const group = state.candleAt(0).change
  assert.equal(group.count, 2)
  assert.equal(group.startMs, 2 * M)
  assert.equal(group.via, 'recovery')
  assert.equal(group.parentUnchanged, true)
  assert.equal(state.candleAt(5 * M).change.count, 1)
  state.setTimeframe(15 * M)
  const coarse = state.candleAt(0).change
  assert.equal(coarse.count, 3)
  assert.equal(coarse.startMs, 2 * M)
  assert.equal(coarse.parentBefore.high, 200)
  assert.equal(coarse.parentAfter.high, 114)
  assert.equal(coarse.parentUnchanged, false)
})

test('latest unpinned evidence predates a pin and two further corrections never overwrite As seen', () => {
  const replay = createReplay()
  const state = new ChartState({ timeframeMs: M })
  const input = state.setSeries(SERIES)
  assert.ok(input.setHistory(replay.snapshot()))
  const first = replay.revise()
  input.push(first)
  state.inspect(FOCUS, 101, 99)
  assert.equal(state.candle.change.before.low, 99.8)
  state.pin()
  assert.equal(state.candle.change.beforePin, true)
  assert.equal(state.detail.changes.length, 0)
  for (const [seq, low] of [[2, 99.5], [3, 99.6]]) input.push({ ...first, seq, slot: { ...first.slot, low } })
  const change = state.candle.change
  assert.equal(change.beforePin, false)
  assert.equal(change.before.low, 99.5)
  assert.equal(change.after.low, 99.6)
  assert.equal(change.parentUnchanged, true)
  assert.equal(state.detail.seen.inspection.first, 'lower')
  assert.equal(state.detail.now.inspection.first, 'upper')
  assert.equal(state.detail.changes[0].before.low, 98.9)
  assert.equal(state.detail.changes[0].after.low, 99.6)
  input.push(first)
  assert.deepEqual(state.candle.change, change)
  state.clearPin()
  state.setTimeframe(5 * M)
  assert.equal(state.candleAt(FOCUS - 2 * M).change.startMs, FOCUS + 6 * S)
  assert.equal(state.candleAt(FOCUS - 2 * M).change.durationMs, S)
  state.setTimeframe(15 * M)
  assert.equal(state.candleAt(FOCUS - 12 * M).change.startMs, FOCUS + 6 * S)
})

test('published quote minutes supply exact range prices over sparse or forming evidence, without invented counts', () => {
  const series = { ...SERIES, baseMs: M / 2 }
  const sparse = snapshot([flat(0, 111), missing(M / 2), flat(M, 88)], M / 2)
  const published = history([{ ...row(0, 100), high: 130, close: 105 }, row(M, 103)], true)
  for (const historyFirst of [false, true]) {
    const state = new ChartState({ timeframeMs: M, quoteStream: true })
    const input = state.setSeries(series)
    if (historyFirst) assert.ok(input.setMinutes(published))
    assert.ok(input.setHistory(sparse))
    if (!historyFirst) assert.ok(input.setMinutes(published))
    state.setRange(0, 2 * M)
    state.selectCandle(0)
    const original = state.getRange()
    assert.equal(original.open, 100)
    assert.equal(original.close, 103)
    assert.equal(original.returnRatio, 103 / 100 - 1)
    assert.deepEqual(original.high, { price: 130, timeMs: 0 })
    assert.deepEqual(original.low, { price: 100, timeMs: 0 })
    assert.equal(original.stale, true)
    assert.equal(original.coverage.history, 2)
    assert.equal(original.coverage.live, 0)
    assert.equal(original.coverage.forming, 0)
    assert.deepEqual(original.volume, { unit: 'quotes', value: null, minutes: 0, partial: true })
    assert.equal(state.candle.source, 'history')
    assert.equal(state.candle.volume.value, null)
    assert.equal(state.candleAt(M).forming, false)
    assert.throws(() => state.inspect(0, 112, 98), /minute history/)
    const previous = state.candle.change
    if (historyFirst) assert.equal(previous, null)
    else assert.equal(previous.kind, 'source-change')
    input.push({ ...sparse, seq: 1, slot: { ...flat(0, 109), volume: 9 } })
    assert.deepEqual(state.candle.change, previous)
    assert.deepEqual(state.getRange(), original)
    input.push({ ...sparse, seq: 2, slot: empty(M / 2) })
    assert.equal(state.candle.change.kind, 'source-change')
    assert.equal(state.candle.change.before.volume, null)
    assert.equal(state.candle.change.after.volume, 9)
    assert.equal(state.candle.source, 'live')
    assert.equal(state.getRange().open, 109)
    assert.deepEqual(state.getRange().volume, { unit: 'quotes', value: 9, minutes: 1, partial: true })
    input.push({ ...sparse, seq: 3, slot: flat(1.5 * M, 107), closedBeforeMs: 2 * M })
    assert.equal(state.getRange().close, 107)
    assert.equal(state.getRange().stale, false)
    assert.deepEqual(state.getRange().volume, { unit: 'quotes', value: 11, minutes: 2, partial: false })
  }
  const ordinary = new ChartState({ timeframeMs: M })
  const input = ordinary.setSeries(series)
  assert.ok(input.setHistory(sparse))
  assert.ok(input.setMinutes(published))
  ordinary.setRange(0, 2 * M)
  assert.equal(ordinary.getRange().open, 111)
  assert.equal(ordinary.getRange().close, null)
  assert.equal(ordinary.getRange().coverage.forming, 1)
  assert.deepEqual(ordinary.getRange().volume, { unit: 'volume', value: 1, minutes: 1, partial: true })
})

test('a sparse quote pin tracks live observation changes separately from the published candle and range', () => {
  const slots = Array.from({ length: 60 }, (_, i) => i === 59 ? missing(i * S)
    : { ...flat(i * S, 100), high: i === 12 ? 102 : 100, low: i === 36 ? 98 : 100 })
  const { state, initial, input, series, push } = loaded(slots, { baseMs: S, quoteStream: true })
  state.setRange(0, M)
  assert.equal(state.inspect(0, 101, 99).first, 'upper')
  state.pin()
  const seen = state.detail.seen
  const published = { startMs: 0, open: 110, high: 125, low: 90, close: 120 }
  assert.ok(input.setMinutes(history([published], true)))
  const displayed = state.candle.change
  const range = state.getRange()
  assert.equal(displayed.kind, 'source-change')
  assert.equal(displayed.via, 'history')
  assert.equal(range.open, 110)
  assert.equal(range.close, 120)
  assert.equal(range.volume.value, null)
  assert.equal(range.stale, true)
  assert.equal(state.detail.observationChange, null)

  const corrected = { ...slots[6], low: 98 }
  push(1, corrected)
  const received = state.detail.observationChange
  assert.equal(received.startMs, 6 * S)
  assert.equal(received.durationMs, S)
  assert.equal(received.kind, 'correction')
  assert.equal(received.via, 'stream')
  assert.equal(received.before.low, 100)
  assert.equal(received.after.low, 98)
  assert.equal(received.parentUnchanged, true)
  assert.deepEqual(received.parentBefore, { open: 100, high: 102, low: 98, close: 100, volume: 59 })
  assert.equal(state.detail.now.inspection.first, 'lower')
  assert.deepEqual(state.candle.change, displayed)
  assert.deepEqual(state.getRange(), range)
  push(1, slots[6]) // duplicate and then a new sequence with identical contents
  push(2, corrected)
  assert.equal(state.detail.observationChange, received)
  assert.equal(state.setSeries(series).setHistory({ ...initial, seq: 2 }), false)
  assert.equal(state.detail.observationChange, received)

  const revised = { ...slots[6], low: 99.5 }
  const snapshot = { ...initial, seq: 3, slots: slots.with(6, revised) }
  assert.ok(state.setSeries(series).setHistory(snapshot))
  const recovered = state.detail.observationChange
  assert.equal(recovered.via, 'recovery')
  assert.equal(recovered.before.low, 98)
  assert.equal(recovered.after.low, 99.5)
  assert.equal(recovered.count, 1)
  assert.equal(recovered.parentUnchanged, true)
  assert.equal(state.detail.seen, seen)
  assert.equal(state.detail.now.inspection.first, 'upper')
  assert.equal(state.detail.changes[0].before.low, 100)
  assert.deepEqual(state.candle.change, displayed)
  assert.deepEqual(state.getRange(), range)
  assert.ok(state.setSeries(series).setHistory(snapshot))
  assert.equal(state.detail.observationChange, recovered)

  const next = state.setSeries(series)
  const many = snapshot.slots.with(2, { ...slots[2], volume: 4 }).with(6, corrected)
  assert.ok(next.setHistory({ ...initial, seq: 5, slots: many.toReversed() }))
  const together = state.detail.observationChange
  assert.equal(together.count, 2)
  assert.equal(together.startMs, 2 * S)
  assert.equal(together.parentBefore.volume, 59)
  assert.equal(together.parentAfter.volume, 62)
  assert.equal(together.parentUnchanged, false)
  assert.ok(next.setMinutes(history([{ ...published, close: 121 }])))
  assert.equal(state.detail.observationChange, together)
  assert.equal(state.candle.change.kind, 'history-refresh')
  state.clearPin()
  assert.equal(state.detail.observationChange, null)
  next.push({ ...initial, seq: 6, slot: slots[6] })
  assert.equal(state.detail.observationChange, null)
  assert.equal(state.candle.change.kind, 'history-refresh')
  state.selectCandle(0)
  assert.equal(state.detail, null)
  next.push({ ...initial, seq: 7, slot: empty(59 * S) })
  state.inspect(0, 101, 99)
  state.pin()
  assert.equal(state.detail.observationChange, null)
  assert.equal(state.detail.seen.bar.volume, 62)
  next.push({ ...initial, seq: 8, slot: corrected })
  assert.equal(state.detail.observationChange.via, 'stream')
  next.push({ ...initial, seq: 9, closedBeforeMs: day + S, slot: flat(day, 100) })
  assert.equal(state.detail, null)
})
