import assert from 'node:assert/strict'
import test from 'node:test'
import { ChartState } from '../../dist/core/index.js'

const minute = 60_000
const series = { symbol: 'TEST', baseMs: minute, tickSize: 0.01 }
const prices = [-125, 0, 1, 68, 100, 120, 90, 96, 105, 115, 120, 178, 50000, 97500, 100000, 3001000,
  2505, 60006, null, 'empty']

function slot(ticks, startMs) {
  if (ticks === null) return { startMs, missing: true }
  if (ticks === 'empty') return { startMs, empty: true }
  const price = ticks / 100
  return { startMs, open: price, high: price, low: price, close: price, volume: 1 }
}

function near(actual, expected) {
  if (expected === null) assert.equal(actual, null)
  else assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) < 1e-10, actual + ' != ' + expected)
}

// Enumerate all eligible pairs in UTC order using small integer tick counts.
// Strict comparison preserves the earliest peak, then earliest trough on ties.
function compare(range, ticks, startMs, from, to) {
  const usable = i => Number.isFinite(ticks[i])
  const time = i => startMs + i * minute
  const known = ticks.slice(from, to).filter(Number.isFinite)
  assert.deepEqual([range.startMs, range.endMs, range.coverage.priced, range.coverage.expected],
    [time(from), time(to), known.length, to - from])
  near(range.returnRatio, usable(from) && ticks[from] !== 0 && usable(to - 1) ? ticks[to - 1] / ticks[from] - 1 : null)
  assert.equal(range.high?.price, known.length ? Math.max(...known) / 100 : undefined)
  assert.equal(range.low?.price, known.length ? Math.min(...known) / 100 : undefined)

  let peak, trough, pairs = 0
  for (let i = from; i < to; i++) {
    if (!usable(i) || ticks[i] <= 0) continue
    for (let j = i + 1; j < to; j++) {
      if (!usable(j)) continue
      pairs++
      if (ticks[j] >= ticks[i]) continue
      if (peak !== undefined && ticks[j] * ticks[peak] >= ticks[trough] * ticks[i]) continue
      peak = i
      trough = j
    }
  }
  const d = range.drawdown
  if (!pairs) {
    assert.equal(d, null)
    return pairs
  }
  near(d.ratio, peak === undefined ? 0 : ticks[trough] / ticks[peak] - 1)
  assert.equal(d.peak?.timeMs, peak === undefined ? undefined : time(peak + 1))
  assert.equal(d.trough?.timeMs, trough === undefined ? undefined : time(trough + 1))
  let state = peak === undefined ? 'not-needed' : 'none'
  let recovery = null
  if (peak !== undefined) {
    for (let i = trough + 1; i < to; i++) {
      if (ticks[i] === 'empty') continue
      if (ticks[i] === null) { state = 'unknown'; break }
      if (ticks[i] >= ticks[peak]) {
        state = 'recovered'
        recovery = time(i + 1)
        break
      }
    }
  }
  assert.equal(d.recovery, state)
  assert.equal(d.recoveryMs, recovery)
  assert.equal(d.durationMs, recovery === null ? null : recovery - time(peak + 1))
  return pairs
}

test('fixed UTC range matches every possible close pair before and after replacements', t => {
  let seed = 919, pairs = 0
  const random = limit => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % limit
  }
  const count = 1500
  for (let n = 0; n < count; n++) {
    const length = 15 + random(35)
    const ticks = Array.from({ length }, () => prices[random(prices.length)])
    // Include pre-epoch times and UTC midnight boundaries.
    const start = ((random(30) - 15) * 1440 - 20) * minute
    const cursor = { epoch: 'A', symbol: series.symbol, closedBeforeMs: start + length * minute }
    const state = new ChartState({ timeframeMs: minute })
    const input = state.setSeries(series)
    assert.ok(input.setHistory({ ...cursor, seq: 0, fromMs: start,
      slots: ticks.map((p, i) => slot(p, start + i * minute)) }))
    const from = random(4), to = length - random(5)
    state.setRange(start + to * minute, start + from * minute)
    pairs += compare(state.getRange(), ticks, start, from, to)
    state.setTimeframe((n % 2 ? 5 : 15) * minute)
    const index = random(length)
    ticks[index] = prices[random(prices.length)]
    input.push({ ...cursor, seq: 1, slot: slot(ticks[index], start + index * minute) })
    pairs += compare(state.getRange(), ticks, start, from, to)
    state.destroy()
  }
  t.diagnostic(count * 2 + ' range summaries and ' + pairs + ' eligible close pairs')
})
