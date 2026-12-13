import assert from 'node:assert/strict'
import test from 'node:test'
import { ChartState } from '../../dist/core/index.js'
import { MINUTE, SECOND, SERIES } from '../../fixtures/minutes.mjs'

const start = Date.UTC(2026, 11, 13, 10, 30)
const DAY = 1_440 * MINUTE
const at = minute => start + minute * MINUTE
const candle = (startMs, open) => ({ startMs, open, high: open + 2, low: open - 1, close: open + 1 })
const price = (startMs, open, volume = 1) => ({ ...candle(startMs, open), volume })
const history = (bars, stale = false) => ({ symbol: SERIES.symbol, bars, stale })
const cursor = { symbol: SERIES.symbol, epoch: 'live', seq: 1 }

function snapshot(fromMs, closedBeforeMs, overrides = [], fallback = 'missing', seq = 1) {
  const byTime = new Map(overrides.map(slot => [slot.startMs, slot]))
  const slots = Array.from({ length: (closedBeforeMs - fromMs) / SECOND }, (_, i) => {
    const startMs = fromMs + i * SECOND
    return byTime.get(startMs) ?? { startMs, [fallback]: true }
  })
  return { ...cursor, seq, fromMs, closedBeforeMs, slots }
}

test('closed minute history is navigable before any live observation and keeps gaps', () => {
  const statuses = []
  const state = new ChartState({ timeframeMs: MINUTE, onStatus: status => statuses.push(status) })
  const input = state.setSeries(SERIES)
  const rows = Array.from({ length: 70 }, (_, i) => candle(at(i), 100 + i)).filter((_, i) => i !== 45)
  assert.ok(input.setMinutes(history(rows.toReversed(), true)))
  assert.equal(state.frontierMs, null)
  assert.equal(state.liveFirstMs, null)
  assert.equal(state.displayFrontierMs, at(70))
  assert.equal(state.firstMs, start)
  assert.equal(state.lastPriceMs, at(69))
  assert.equal(state.lastPrice, 170)
  assert.deepEqual(statuses, [{ state: 'loading' }])
  assert.equal(state.bucket(at(69)).history, 'only')
  assert.equal(state.bucket(at(69)).stale, true)
  assert.equal(state.bucket(at(69)).bar.volume, 0)
  assert.deepEqual(state.bucket(at(45)), { startMs: at(45), state: 'incomplete', truncated: false, bar: null })
  assert.throws(() => state.inspect(at(69), 171, 168), /without second-level evidence/)
  state.pin()
  assert.equal(state.detail, null)
  assert.ok(state.visible().some(bucket => bucket.startMs === at(69)))
  state.pan(160, 600)
  state.zoom(200, 200, 0.8, 600)
  const viewport = state.viewport
  assert.equal(viewport.following, false)
  assert.ok(input.setHistory(snapshot(at(70), at(70) + SECOND, [price(at(70), 170)])))
  assert.deepEqual(state.viewport, viewport)
  assert.equal(state.frontierMs, at(70) + SECOND)
  assert.equal(state.lastPrice, 171)
  state.setTimeframe(5 * MINUTE)
  assert.equal(state.bucket(at(65)).history, 'only')
  assert.equal(state.bucket(at(45)).state, 'incomplete')
  state.goLive()
  assert.ok(state.viewport.following)
})

test('both arrival orders aggregate once per minute and leave unrelated cached buckets intact', () => {
  const bars = [candle(start, 20), candle(at(2), 999), candle(at(4), 60), candle(at(10), 40)]
  const live = snapshot(at(2) + SECOND, at(15), [price(at(2) + SECOND, 50, 3), price(at(3), 70)])
  const outcomes = []
  for (const minutesFirst of [true, false]) {
    const status = []
    const state = new ChartState({ timeframeMs: MINUTE, onStatus: entry => status.push(entry) })
    const input = state.setSeries(SERIES)
    if (minutesFirst) assert.ok(input.setMinutes(history(bars)))
    assert.ok(input.setHistory(live))
    if (!minutesFirst) assert.ok(input.setMinutes(history(bars)))
    assert.equal(state.bucket(at(2)).history, undefined)
    assert.equal(state.bucket(at(2)).state, 'incomplete')
    assert.deepEqual(state.bucket(at(2)).bar, { open: 50, high: 52, low: 49, close: 51, volume: 3 })
    assert.equal(state.bucket(at(4)).history, 'only')
    assert.equal(state.bucket(at(4)).state, 'incomplete')
    assert.equal(state.lastPriceMs, at(10))
    assert.equal(state.lastPrice, 41)
    assert.equal(state.firstMs, start)
    assert.equal(state.liveFirstMs, at(2) + SECOND)
    const untouched = state.bucket(at(10))
    state.setTimeframe(5 * MINUTE)
    const five = state.bucket(start)
    assert.deepEqual(five, { startMs: start, history: 'mixed', stale: false, state: 'incomplete', truncated: false,
      bar: { open: 20, high: 72, low: 19, close: 61, volume: 4 } })
    assert.throws(() => state.inspect(start, 25, 19), /without second-level evidence/)
    state.setTimeframe(15 * MINUTE)
    const fifteen = state.bucket(start)
    assert.deepEqual(fifteen, { ...five, bar: { ...five.bar, close: 41 } })
    input.push({ ...cursor, seq: 2, closedBeforeMs: at(15), slot: price(at(3), 65, 2) })
    assert.deepEqual(state.bucket(start).bar, { open: 20, high: 67, low: 19, close: 41, volume: 5 })
    state.setTimeframe(MINUTE)
    assert.equal(state.bucket(at(10)), untouched)
    outcomes.push([five, fifteen, status])
  }
  assert.deepEqual(outcomes[0], outcomes[1])
})

test('quote streams keep published minute prices over sparse observations in either arrival order', () => {
  const first = { startMs: start, open: 100, high: 110, low: 100, close: 106 }
  const last = { startMs: at(1), open: 106, high: 107, low: 101, close: 102 }
  const context = history([first, last], true)
  for (const minutesFirst of [true, false]) {
    const state = new ChartState({ timeframeMs: MINUTE, quoteStream: true })
    const input = state.setSeries(SERIES)
    const t = start + 5 * SECOND
    const latest = at(1) + (minutesFirst ? 0 : 5 * SECOND)
    const live = snapshot(t, at(1) + 20 * SECOND, [price(t, 109, 9), price(latest, 102, 3)])
    if (minutesFirst) assert.ok(input.setMinutes(context))
    assert.ok(input.setHistory(live))
    if (!minutesFirst) assert.ok(input.setMinutes(context))
    for (const { startMs, ...prices } of [first, last]) {
      assert.deepEqual(state.bucket(startMs), { startMs, bar: { ...prices, volume: 0 },
        history: 'only', stale: true, state: 'complete', truncated: false })
    }
    assert.equal(state.frontierMs, live.closedBeforeMs)
    assert.equal(state.lastPriceMs, at(1))
    assert.equal(state.lastPrice, last.close)
    assert.throws(() => state.inspect(start, 102, 99), /without second-level evidence/)

    input.push({ ...cursor, seq: 2, closedBeforeMs: at(2), slot: price(at(1) + 20 * SECOND, 99) })
    assert.equal(state.lastPrice, last.close)
    assert.ok(input.setMinutes(history([first, { ...last, close: 101 }])))
    assert.equal(state.lastPrice, 101)
    // Keep a real price gap at the start of the quote-only tail.
    input.push({ ...cursor, seq: 3, closedBeforeMs: at(3), slot: price(at(2), 98, 7) })
    assert.equal(state.bucket(at(2)).bar.open, 98)
    assert.equal(state.lastPriceMs, at(2))
    assert.equal(state.lastPrice, 99)
    for (const timeframe of [5, 15]) {
      state.setTimeframe(timeframe * MINUTE)
      assert.equal(state.bucket(start).history, 'mixed')
      assert.deepEqual(state.bucket(start).bar, { open: 100, high: 110, low: 97, close: 99, volume: 7 })
    }
  }
})

test('closed quote candles distinguish sparse seconds from missing UTC minutes without proving endpoints', () => {
  const state = new ChartState({ timeframeMs: MINUTE, quoteStream: true })
  const input = state.setSeries(SERIES)
  const ticks = Array.from({ length: 15 }, (_, i) => price(at(i) + 5 * SECOND, 100 + i, 60))
  assert.ok(input.setHistory(snapshot(ticks[0].startMs, at(15), ticks)))
  assert.equal(state.bucket(start).state, 'sparse')
  assert.equal(state.bucket(start).truncated, true)
  assert.equal(state.bucket(at(1)).state, 'sparse')
  assert.equal(state.candleAt(start).coverage.partial, 1)
  state.setRange(start, at(15))
  const observed = state.getRange()
  assert.equal(observed.coverage.priced, 15)
  assert.equal(observed.coverage.partial, 15)
  assert.deepEqual(observed.volume, { unit: 'quotes', value: 900, minutes: 15, partial: true })
  assert.equal(observed.open, null)
  assert.equal(observed.close, null)
  assert.equal(observed.returnRatio, null)
  assert.equal(state.inspect(start, 102, 99).reason, 'missing-coverage')
  for (const minutes of [5, 15]) {
    state.setTimeframe(minutes * MINUTE)
    assert.equal(state.bucket(start).state, 'sparse')
  }

  input.push({ ...cursor, seq: 2, closedBeforeMs: at(15), slot: { startMs: ticks[2].startMs, missing: true } })
  for (const minutes of [15, 5, 1]) {
    state.setTimeframe(minutes * MINUTE)
    const bucket = state.bucket(minutes === 1 ? at(2) : start)
    assert.equal(bucket.state, 'incomplete')
    assert.equal(bucket.bar === null, minutes === 1)
  }
  assert.equal(state.getRange().coverage.missing, 1)
  assert.ok(input.setMinutes(history([candle(at(2), 50)])))
  assert.equal(state.bucket(at(2)).state, 'complete')
  assert.equal(state.getRange().coverage.missing, 0)
  assert.equal(state.getRange().coverage.partial, 14)
  for (const minutes of [5, 15]) {
    state.setTimeframe(minutes * MINUTE)
    assert.equal(state.bucket(start).state, 'sparse')
    assert.equal(state.bucket(start).history, 'mixed')
  }
  assert.ok(input.setMinutes(history(ticks.map((_, i) => candle(at(i), 80 + i)))))
  assert.equal(state.bucket(start).state, 'complete')
  assert.equal(state.bucket(start).history, 'only')
  assert.equal(state.getRange().volume.value, null)
})

test('a late quote can resolve a missing minute in a quote-only group without changing replay semantics', () => {
  for (const quoteStream of [false, true]) {
    const state = new ChartState({ timeframeMs: 5 * MINUTE, quoteStream })
    const input = state.setSeries(SERIES)
    const ticks = [0, 1, 3, 4].map(i => price(at(i), 100))
    assert.ok(input.setHistory(snapshot(start, at(5) - SECOND, ticks)))
    assert.equal(state.bucket(start).state, 'forming')
    input.push({ ...cursor, seq: 2, closedBeforeMs: at(5), slot: price(at(5) - SECOND, 103) })
    assert.equal(state.bucket(start).state, 'incomplete')
    input.push({ ...cursor, seq: 3, closedBeforeMs: at(5), slot: price(at(2), 104) })
    assert.equal(state.bucket(start).state, quoteStream ? 'sparse' : 'incomplete')
    assert.equal(state.bucket(start).bar.volume, 6)
  }
})

test('a mixed quote candle is forming while one priced minute still awaits closure or published prices', () => {
  for (const minutesFirst of [true, false]) {
    const state = new ChartState({ timeframeMs: 5 * MINUTE, quoteStream: true })
    const input = state.setSeries(SERIES)
    const bars = [0, 1, 3, 4].map(i => candle(at(i), 100 + i))
    if (minutesFirst) assert.ok(input.setMinutes(history(bars)))
    assert.ok(input.setHistory(snapshot(at(2), at(2) + SECOND, [price(at(2), 80)])))
    if (!minutesFirst) assert.ok(input.setMinutes(history(bars)))
    assert.equal(state.candleAt(start).coverage.priced, 5)
    assert.equal(state.candleAt(start).coverage.missing, 0)
    assert.equal(state.candleAt(start).forming, true)
    assert.equal(state.bucket(start).state, 'forming')
    assert.equal(state.bucket(start).bar.low, 79)
    if (minutesFirst) {
      input.push({ ...cursor, seq: 2, closedBeforeMs: at(3), slot: price(at(2) + SECOND, 81) })
      assert.equal(state.bucket(start).state, 'sparse')
      assert.equal(state.bucket(start).bar.low, 79)
    } else {
      assert.ok(input.setMinutes(history([...bars, candle(at(2), 102)])))
      assert.equal(state.bucket(start).state, 'complete')
      assert.equal(state.bucket(start).bar.low, 99)
      assert.equal(state.frontierMs, at(2) + SECOND)
    }
    assert.equal(state.candleAt(start).forming, false)
  }
})

test('published prices leave quote pins intact and yield to complete live or verified empty minutes', () => {
  const state = new ChartState({ timeframeMs: MINUTE, quoteStream: true })
  const input = state.setSeries(SERIES)
  const missing = { startMs: start + SECOND, missing: true }
  assert.ok(input.setHistory(snapshot(start, at(2), [price(start, 100), missing], 'empty')))
  state.inspect(start, 102, 99)
  state.pin()
  const seen = state.detail.seen
  assert.ok(input.setMinutes(history([candle(start, 110), candle(at(1), 120)])))
  assert.equal(state.bucket(at(1)).bar, null)
  assert.equal(state.lastPrice, 111)
  input.push({ ...cursor, seq: 2, closedBeforeMs: at(2), slot: price(start, 99) })
  assert.equal(state.lastPrice, 111)
  assert.equal(state.detail.seen, seen)
  assert.equal(state.detail.now.bar.close, 100)
  assert.equal(state.detail.now.slots[1].missing, true)
  input.push({ ...cursor, seq: 3, closedBeforeMs: at(2), slot: { startMs: missing.startMs, empty: true } })
  assert.equal(state.bucket(start).state, 'complete')
  assert.equal(state.bucket(start).history, undefined)
  assert.equal(state.lastPrice, 100)
  input.push({ ...cursor, seq: 4, closedBeforeMs: at(2), slot: missing })
  assert.equal(state.bucket(start).history, 'only')
  assert.equal(state.lastPrice, 111)
  assert.equal(state.detail.seen, seen)
})

test('a later display frontier cannot close a live candle or override a verified empty', () => {
  const state = new ChartState({ timeframeMs: MINUTE })
  const input = state.setSeries(SERIES)
  assert.ok(input.setMinutes(history([candle(at(1), 20), candle(at(2), 30), candle(at(3), 40)])))
  const hole = { startMs: at(2) + SECOND, missing: true }
  assert.ok(input.setHistory(snapshot(at(1), at(3) + 20 * SECOND, [hole, price(at(3), 100)], 'empty')))
  assert.equal(state.bucket(at(1)).bar, null)
  assert.equal(state.bucket(at(1)).state, 'complete')
  assert.equal(state.bucket(at(2)).history, 'only')
  assert.equal(state.bucket(at(2)).state, 'incomplete')
  assert.equal(state.bucket(at(3)).state, 'forming')
  assert.equal(state.bucket(at(3)).history, undefined)
  assert.equal(state.displayFrontierMs, at(4))
  assert.equal(state.frontierMs, at(3) + 20 * SECOND)
  assert.equal(state.lastPrice, 101)
  assert.throws(() => state.inspect(at(3), 102, 99), /closed candle/)
  input.push({ ...cursor, seq: 2, closedBeforeMs: state.frontierMs, slot: { startMs: at(3), empty: true } })
  assert.equal(state.bucket(at(3)).history, 'only')
  assert.equal(state.lastPriceMs, at(3))
  assert.equal(state.lastPrice, 41)
  const rebound = state.setSeries(SERIES)
  assert.ok(rebound.setHistory(snapshot(at(1), at(4), [hole], 'empty', 2)))
  assert.equal(state.bucket(at(3)).bar, null)
  assert.equal(state.lastPriceMs, at(2))
  assert.equal(state.lastPrice, 31)
  rebound.push({ ...cursor, seq: 3, closedBeforeMs: at(4), slot: { startMs: hole.startMs, empty: true } })
  assert.equal(state.lastPriceMs, null)
  assert.equal(state.lastPrice, null)
})

test('context, live corrections and reconnect preserve existing pins and keep their evidence live-only', () => {
  const state = new ChartState({ timeframeMs: 5 * MINUTE })
  const initial = state.setSeries(SERIES)
  const atPrice = at(2) + SECOND
  const context = history([candle(start, 20), candle(at(2), 999)])
  assert.ok(initial.setHistory(snapshot(at(1), at(5), [price(atPrice, 100)])))
  state.inspect(start, 102, 99)
  assert.ok(state.canPin)
  state.pin()
  const detail = state.detail
  state.pan(100, 600)
  const viewport = state.viewport
  assert.ok(initial.setMinutes(context))
  assert.equal(state.detail, detail)
  assert.equal(state.bucket(start).bar.open, 20)
  assert.equal(state.bucket(start).history, 'mixed')
  const revised = { ...price(atPrice, 100), low: 98 }
  initial.push({ ...cursor, seq: 2, closedBeforeMs: at(5), slot: revised })
  assert.equal(state.detail.now.bar.open, 100)
  assert.equal(state.detail.now.bar.low, 98)
  assert.equal(state.detail.now.slots[0].missing, true)
  assert.equal(state.detail.changes.length, 1)
  assert.equal(state.detail.seen, detail.seen)
  const resumed = state.setSeries(SERIES)
  assert.ok(resumed.setMinutes(context))
  assert.equal(state.status.state, 'stale')
  assert.ok(resumed.setHistory(snapshot(at(1), at(5), [revised], 'missing', 2)))
  assert.deepEqual(state.viewport, viewport)
  assert.equal(state.detail.seen, detail.seen)
  state.clearPin()
  assert.equal(state.detail.now.bar.open, 100)
  assert.equal(state.canPin, false)
  state.pin()
  assert.equal(state.detail.seen, null)
  assert.throws(() => state.inspect(start, 102, 99), /without second-level evidence/)
})

test('live-first minute context grows the initial fit, while a manually chosen view stays fixed', () => {
  const historical = history(Array.from({ length: 70 }, (_, i) => candle(at(i), 100)))
  for (const manual of [true, false]) {
    const state = new ChartState({ timeframeMs: MINUTE })
    const input = state.setSeries(SERIES)
    assert.ok(input.setHistory(snapshot(at(69), at(70), [price(at(69), 100)])))
    if (manual) state.zoom(200, 200, 0.8, 600)
    const before = state.viewport
    assert.ok(input.setMinutes(historical))
    if (manual) assert.deepEqual(state.viewport, before)
    else {
      assert.ok(state.viewport.following)
      assert.equal(state.viewport.spanMs, 48 * MINUTE)
    }
  }
})

test('invalid, stale-handle and expired minute context never modify live state', () => {
  let resyncs = 0, changes = 0
  const state = new ChartState({ timeframeMs: MINUTE, onResync: () => resyncs++ }, () => changes++)
  const first = state.setSeries(SERIES)
  const data = history([candle(start, 20), candle(at(1), 30)])
  assert.ok(first.setMinutes(data))
  const accepted = state.bucket(start)
  const changeCount = changes
  const invalid = [null, { ...data, symbol: 'OTHER' }, { ...data, stale: 1 }, history([]),
    history([null]), history([candle(start + 1, 20)]), history([candle(start, 20.0001)]),
    history([{ ...candle(start, 20), low: 100 }]), history([{ ...candle(start, 20), high: Infinity }]),
    history([candle(start, 20), candle(start, 21)]), history([candle(start, 20), candle(start + DAY, 21)]),
    history([candle(start, 20)])]
  for (const bad of invalid) assert.equal(first.setMinutes(bad), false)
  assert.equal(state.bucket(start), accepted)
  assert.equal(changes, changeCount)
  first.disconnected()
  assert.equal(resyncs, 1)
  assert.equal(first.setMinutes(data), false)
  const resumed = state.setSeries(SERIES)
  assert.deepEqual(state.status, { state: 'stale' })
  const pastDay = start + DAY
  assert.ok(resumed.setHistory(snapshot(pastDay, pastDay + SECOND, [price(pastDay, 100)])))
  assert.equal(state.bucket(start), null)
  assert.equal(state.bucket(at(1)).history, 'only')
  assert.equal(state.firstMs, at(1))
  const farFuture = pastDay + 20 * DAY
  resumed.push({ ...cursor, seq: 2, closedBeforeMs: farFuture + SECOND, slot: price(farFuture, 1000) })
  assert.equal(state.firstMs, farFuture + SECOND - DAY)
  assert.equal(state.frontierMs, farFuture + SECOND)
  assert.equal(state.displayFrontierMs, state.frontierMs)
  assert.equal(state.bucket(at(1)), null)
  assert.equal(state.lastPrice, 1001)
  state.setSeries({ ...SERIES, symbol: 'OTHER' })
  assert.equal(resumed.setMinutes(data), false)
  assert.equal(state.displayFrontierMs, null)
})
