import assert from 'node:assert/strict'
import test from 'node:test'
import { init } from 'which-came-first'
import { ChartState, priceRange, priceStep, priceY, timeX, xTime, yPrice } from '../../dist/core/index.js'
import { FOCUS, MINUTE, minute, SECOND, SERIES, TIE } from '../../fixtures/minutes.mjs'
import { createReplay } from '../../server/replay.mjs'

const end = FOCUS + MINUTE
const day = 86_400_000
const cursor = { symbol: SERIES.symbol, epoch: 'one', seq: 41, closedBeforeMs: end }
const snapshot = () => ({ ...cursor, fromMs: FOCUS, slots: minute() })
const bar = startMs => ({ startMs, open: 100, high: 100.2, low: 99.8, close: 100, volume: 1 })
const mutation = { ...cursor, seq: 42, slot: bar(FOCUS) }

function setup(options = {}, history = snapshot()) {
  const state = new ChartState({ timeframeMs: MINUTE, ...options })
  const input = state.setSeries(SERIES)
  assert.ok(input.setHistory(history))
  return { state, input }
}

test('native ESM imports in Node without browser globals', () => {
  assert.equal(typeof init, 'function')
  assert.equal(typeof document, 'undefined')
})

test('malformed snapshots are rejected without modifying accepted data, cursor, viewport or pin', () => {
  const slots = minute()
  const invalid = [
    null, { symbol: 'x' }, { epoch: '' }, { seq: 40 }, { seq: 42.5 }, { fromMs: FOCUS - 1 },
    { closedBeforeMs: end + 1 }, { fromMs: FOCUS - day }, { slots: false },
    { slots: slots.slice(1) }, { slots: [slots[1], ...slots.slice(1)] },
    { slots: [bar(end), ...slots.slice(1)] }, { slots: [bar(FOCUS + 1), ...slots.slice(1)] },
    { slots: [null, ...slots.slice(1)] }, { slots: [{ ...slots[0], high: Infinity }, ...slots.slice(1)] },
    { slots: [{ ...slots[0], missing: true }, ...slots.slice(1)] },
  ]
  for (const bad of invalid) {
    let resync = 0
    const { state } = setup({ onResync: () => ++resync })
    state.inspect(FOCUS, 101, 99)
    state.pin()
    const original = state.detail
    const viewport = state.viewport
    const handle = state.setSeries(SERIES)
    assert.equal(handle.setHistory(bad && { ...snapshot(), ...bad }), false)
    assert.equal(resync, 1)
    assert.equal(state.detail, original)
    assert.equal(state.frontierMs, end)
    assert.deepEqual(state.viewport, viewport)
    assert.equal(handle.setHistory(snapshot()), false)
    assert.equal(state.status.state, 'stale')
    assert.equal(resync, 1)
  }
})

test('malformed mutations never reach the chart. Duplicate cursors are ignored before the frontier check', () => {
  const invalid = [
    null, { epoch: 'two' }, { symbol: 'x' }, { seq: 42.5 }, { closedBeforeMs: end - SECOND },
    { closedBeforeMs: end + 1 }, { slot: bar(end) }, { slot: bar(FOCUS + 1) },
    { slot: { startMs: FOCUS, empty: true, missing: true } },
    ...[{ open: undefined }, { high: 99 }, { low: 101 }, { low: -Infinity }, { volume: -1 },
      { volume: NaN }, { close: 100.005 }].map(fields => ({ slot: { ...bar(FOCUS), ...fields } })),
  ]
  for (const bad of invalid) {
    let count = 0
    const { state, input } = setup({ onResync: () => ++count })
    const group = state.bucket(FOCUS)
    input.push({ ...cursor, closedBeforeMs: FOCUS, slot: null })
    assert.equal(count, 0)
    input.push(bad && { ...mutation, ...bad })
    input.disconnected()
    input.push(mutation)
    assert.equal(count, 1)
    assert.equal(state.bucket(FOCUS), group)
    assert.equal(state.status.state, 'stale')
  }
})

test('whole replacements can lower extrema, replace volume and blank a price-free interval', () => {
  const { state, input } = setup()
  input.push({ ...mutation, slot: { ...bar(FOCUS + 12_000), volume: 5 } })
  assert.deepEqual(state.bucket(FOCUS).bar, { open: 100, high: 100.4, low: 98.6, close: 100.3, volume: 64 })
  input.push({ ...mutation, seq: 43, slot: { startMs: end - SECOND, empty: true } })
  assert.equal(state.lastPriceMs, end - 2 * SECOND)
  assert.equal(state.lastPrice, 100)
  const empty = minute().map(({ startMs }) => ({ startMs, empty: true }))
  assert.ok(state.setSeries(SERIES).setHistory({ ...snapshot(), seq: 44, slots: empty }))
  assert.equal(state.bucket(FOCUS).bar, null)
  assert.equal(state.bucket(FOCUS).state, 'complete')
  assert.equal(state.lastPrice, null)
  assert.throws(() => state.inspect(FOCUS, 101, 99), RangeError)
})

test('skips are reported once in contiguous ranges. Reconnect preserves existing holes and verified empties', () => {
  const gaps = []
  const { state, input } = setup({ onStatus: status => { if (status.newGap) gaps.push(status.newGap) } })
  input.push({ ...mutation, closedBeforeMs: end + 5_000, slot: { startMs: end + 2_000, empty: true } })
  assert.deepEqual(gaps, [[end, end + 2_000], [end + 3_000, end + 5_000]])
  assert.equal(state.bucket(end).state, 'forming')
  assert.throws(() => state.inspect(end, 101, 99), RangeError)
  const tail = [0, 1, 2, 3, 4].map(i => ({ startMs: end + i * SECOND, [i === 2 ? 'empty' : 'missing']: true }))
  const reconnect = state.setSeries(SERIES)
  assert.ok(reconnect.setHistory({
    ...snapshot(), seq: 42, closedBeforeMs: end + 5_000, slots: [...minute(), ...tail].reverse(),
  }))
  assert.equal(gaps.length, 2)
  reconnect.push({ ...mutation, seq: 43, closedBeforeMs: end + MINUTE, slot: bar(end) })
  assert.equal(gaps.length, 3)
  assert.deepEqual(gaps[2], [end + 5_000, end + MINUTE])
  assert.equal(state.bucket(end).state, 'incomplete')
  assert.equal(state.inspect(end, 101, 99).reason, 'missing-coverage')
})

test('24h retention with holes, rejection before expiry, one explanation and no resurrection or cross-symbol effects', () => {
  const reasons = []
  const { state } = setup({ onPinCleared: reason => reasons.push(reason) })
  const other = setup().state
  other.setSeries({ ...SERIES, symbol: 'OTHER' }).setHistory({ ...snapshot(), symbol: 'OTHER' })
  state.inspect(FOCUS, 101, 99)
  state.pin()
  const future = FOCUS + day + SECOND
  assert.equal(state.setSeries(SERIES).setHistory({ ...snapshot(), seq: 42, closedBeforeMs: future }), false)
  assert.ok(state.detail.seen)
  assert.deepEqual(reasons, [])
  const input = state.setSeries(SERIES)
  assert.ok(input.setHistory(snapshot()))
  input.push({ ...mutation, closedBeforeMs: future - SECOND, slot: bar(future - 2 * SECOND) })
  assert.ok(state.detail.seen)
  input.push({ ...mutation, seq: 43, closedBeforeMs: future, slot: bar(future - SECOND) })
  assert.equal(state.firstMs, FOCUS + SECOND)
  assert.equal(state.detail, null)
  assert.deepEqual(reasons, ['expired'])
  assert.equal(state.bucket(FOCUS).truncated, true)
  assert.equal(state.bucket(FOCUS).bar.volume, 59)
  assert.equal(state.bucket(FOCUS + MINUTE).bar, null)
  assert.equal(state.bucket(FOCUS + MINUTE).state, 'incomplete')
  input.push({ ...mutation, seq: 44, closedBeforeMs: future, slot: { ...bar(FOCUS), high: 999 } })
  input.push({ ...mutation, seq: 45, closedBeforeMs: future, slot: { ...bar(FOCUS + SECOND), high: 102 } })
  assert.equal(state.bucket(FOCUS).bar.high, 102)
  assert.equal(state.status.state, 'live')
  assert.equal(other.frontierMs, end)
  assert.equal(other.bucket(FOCUS).bar.high, 101.4)
  assert.deepEqual(reasons, ['expired'])
})

test('coarse bases, truncated selection and series identity', () => {
  const reasons = []
  const state = new ChartState({ timeframeMs: MINUTE, onPinCleared: reason => reasons.push(reason) })
  for (const patch of [{ tickSize: 0 }, { baseMs: 7_000 }, { symbol: '' }]) {
    assert.throws(() => state.setSeries({ ...SERIES, ...patch }), RangeError)
  }
  const series = { ...SERIES, baseMs: 5_000 }
  const input = state.setSeries(series)
  const slots = Array.from({ length: 11 }, (_, i) => bar(FOCUS + (i + 1) * 5_000))
  slots[1].high = 101
  assert.ok(input.setHistory({ ...snapshot(), fromMs: FOCUS + 5_000, slots }))
  assert.equal(state.bucket(FOCUS).truncated, true)
  const answer = state.inspect(FOCUS, 101, 99)
  assert.equal(answer.provisionalOpen, true)
  assert.equal(answer.reason, 'missing-coverage')
  state.pin()
  input.push({ ...mutation, slot: bar(FOCUS + 10_000) })
  assert.equal(state.detail.seen.slots.length, 12)
  state.setSeries({ ...series, tickSize: 0.1 })
  assert.equal(state.detail, null)
  assert.deepEqual(reasons, ['series'])
  assert.equal(state.frontierMs, null)
  input.disconnected()
  assert.equal(state.status.state, 'loading')
})

test('pointer and pinch anchors, clipped overscan, scale inverses, stable history and resumed following', () => {
  const server = createReplay()
  const { state, input } = setup({}, server.snapshot())
  const w = 732
  state.pan(320, w)
  const before = state.viewport
  assert.equal(before.following, false)
  const anchor = xTime(250, before, w)
  state.zoom(250, 310, 0.8, w)
  assert.ok(Math.abs(timeX(anchor, state.viewport, w) - 310) < 0.001)
  const focus = xTime(200, state.viewport, w)
  state.zoom(200, 200, 0.9, w)
  assert.ok(Math.abs(timeX(focus, state.viewport, w) - 200) < 0.001)
  assert.equal(state.visible(500).length, state.visible(0).length + 2)
  const fixed = state.viewport
  for (let i = 0; i < 65; i++) input.push(server.advance())
  assert.deepEqual(state.viewport, fixed)
  state.setTimeframe(300_000)
  assert.deepEqual(state.viewport, fixed)
  state.goLive()
  assert.equal(state.viewport.following, true)
  const current = state.viewport.leftMs
  for (let i = 0; i < 300; i++) input.push(server.advance())
  assert.equal(state.viewport.leftMs, current + 300_000)
  const flat = priceRange(100, 100, .01)
  assert.ok(flat.min < 100 && flat.max > 100)
  assert.equal(yPrice(priceY(100.01, flat, 300), flat, 300), 100.01)
  assert.equal(priceStep({ min: 0, max: 8 }, 400, .01), 1)
})

test('destroy and reentrant stale callbacks invalidate handles before host notification', () => {
  let destroyCount = 0, resync = 0
  let input
  const state = new ChartState({
    timeframeMs: MINUTE,
    onDestroy() {
      destroyCount++
      input.disconnected()
      assert.equal(input.setHistory(snapshot()), false)
      state.destroy()
    },
    onStatus(status) { if (status.state === 'stale') state.destroy() },
    onResync() { resync++ },
  })
  input = state.setSeries(SERIES)
  assert.ok(input.setHistory(snapshot()))
  input.disconnected()
  input.push(mutation)
  state.destroy()
  assert.equal(destroyCount, 1)
  assert.equal(resync, 0)
  assert.equal(state.series, null)
  assert.equal(state.detail, null)
})

test('large tick counts round-trip without inventing hits, including decimal and computed prices', () => {
  for (const { tickSize, low, decimal, open, outside } of [
    { tickSize: 1e-6, low: 1000000000003 * 1e-6, decimal: 1000000.000003, open: 1000001, outside: 999999 },
    { tickSize: 1e-8, low: 10000.00000004, decimal: 10000.00000004, open: 10001, outside: 9999 },
  ]) {
    const state = new ChartState({ timeframeMs: MINUTE })
    const input = state.setSeries({ ...SERIES, baseMs: MINUTE, tickSize })
    const slot = { startMs: 0, open, high: open, low, close: open, volume: 1 }
    const info = { ...cursor, closedBeforeMs: MINUTE }
    assert.ok(input.setHistory({ ...info, fromMs: 0, slots: [slot] }))
    assert.equal(state.bucket(0).bar.low, decimal)
    assert.deepEqual(state.inspect(0, open + 1, outside), {
      first: 'neither', upper: 'no-hit', lower: 'no-hit', provisionalOpen: false,
    })
    state.pin()
    state.setLevels(open + 1, decimal)
    assert.deepEqual(state.detail.seen.inspection.lower, { observedMs: 0, firstProven: true })
    input.push({ ...info, seq: 42, slot: { ...slot, low: decimal } })
    assert.equal(state.detail.changes.length, 0)
    assert.equal(state.detail.now.inspection.first, 'lower')
    assert.throws(() => state.setLevels(open + 1, decimal + tickSize / 2), RangeError)
    state.restoreLevels()
    assert.equal(state.detail.now.inspection.first, 'neither')
    assert.equal(state.detail.seen.inspection.first, 'neither')
  }
})
