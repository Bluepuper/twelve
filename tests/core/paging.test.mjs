import assert from 'node:assert/strict'
import test from 'node:test'
import { ChartState } from '../../dist/core/index.js'
import { MINUTE, SERIES } from '../fixtures/minutes.mjs'

const DAY = 1440 * MINUTE
const origin = Date.UTC(2025, 4, 10, 10, 43)
const day = index => origin - index * DAY
const prices = (beforeMs, open) => ({
  symbol: SERIES.symbol,
  bars: Array.from({ length: 1440 }, (_, i) => ({
    startMs: beforeMs - DAY + i * MINUTE, open, low: open - 1, high: open + 2, close: open + 1,
  })),
})

test('paging evicts distant days, protects a measurement and reloads toward the live day after a refresh', () => {
  const requests = []
  const state = new ChartState({
    timeframeMs: MINUTE, quoteStream: true, onHistoryEdge: (ms, edge) => requests.push([ms, edge]),
  })
  const input = state.setSeries(SERIES)
  assert.ok(input.setMinutes({ ...prices(day(-1), 100), stale: false }))
  assert.deepEqual(requests, [])
  for (let i = 1; i <= 6; i++) {
    state.pan(100_000, 400)
    const view = state.viewport
    assert.deepEqual(requests.at(-1), [day(i - 1), 'left'])
    assert.equal(input.setMinutePage(day(i - 1), prices(day(i - 1), 100 - i)), 'loaded')
    assert.deepEqual(state.viewport, view)
    if (i === 1) state.setRange(day(1), day(1) + MINUTE)
  }
  assert.equal(requests.length, 6)
  assert.equal(state.bucket(day(2)), null)
  assert.equal(state.getRange().open, 99)
  assert.equal(state.bucket(day(1)).bar.open, 99)
  state.clearRange()
  assert.equal(state.bucket(day(1)), null)
  const view = state.viewport
  assert.ok(input.setMinutes({ ...prices(day(-1) + MINUTE, 101), stale: false }))
  assert.deepEqual(state.viewport, view)
  for (const i of [2, 1]) {
    state.pan(-100_000, 400)
    assert.deepEqual(requests.at(-1), [day(i - 1), 'right'])
    assert.equal(input.setMinutePage(day(i - 1), prices(day(i - 1), 100 - i)), 'loaded')
  }
  assert.equal(state.bucket(day(1)).bar.open, 99)
  assert.equal(state.bucket(origin).bar.open, 100)
  assert.equal(state.bucket(origin + MINUTE).bar.open, 101)
  assert.equal(state.bucket(day(6)), null)
  state.goLive()
  assert.equal(state.viewport.following, true)
  assert.equal(state.lastPrice, 102)
  assert.equal(requests.length, 8)
  state.destroy()
})
