import assert from 'node:assert/strict'
import test from 'node:test'
import { ChartState } from '../../dist/core/index.js'
import { createReplay } from '../../server/replay.mjs'
import { FOCUS, MINUTE, SECOND, SERIES } from '../../fixtures/minutes.mjs'

// Reference implementation uses the original server log, independent of which
// callbacks the client receives. No engine helpers or cached buckets are used.
function reference(initial, log) {
  const byTime = new Map(initial.slots.map(slot => [slot.startMs, slot]))
  const epochs = [...new Set([initial.epoch, ...log.map(event => event.epoch)])]
  const chronological = [...log].sort((a, b) => epochs.indexOf(a.epoch) - epochs.indexOf(b.epoch) || a.seq - b.seq)
  for (const event of chronological) byTime.set(event.slot.startMs, event.slot)
  const { symbol, epoch, seq, closedBeforeMs } = chronological.at(-1) ?? initial
  const first = Math.max(initial.fromMs, closedBeforeMs - 86_400_000)
  const slots = []
  for (let t = first; t < closedBeforeMs; t += SECOND) {
    slots.push(byTime.get(t) ?? { startMs: t, missing: true })
  }
  return { first, slots, cursor: { symbol, epoch, seq, closedBeforeMs } }
}

function referenceBar(slots) {
  const prices = slots.filter(s => 'open' in s)
  if (prices.length === 0) return null
  return {
    open: prices[0].open,
    high: Math.max(...prices.map(s => s.high)),
    low: Math.min(...prices.map(s => s.low)),
    close: prices.at(-1).close,
    volume: prices.reduce((sum, s) => sum + s.volume, 0),
  }
}

function referenceInspection(slots, upper, lower) {
  const firstGap = slots.findIndex(s => s.missing)
  const u = slots.findIndex(s => s.high >= upper)
  const l = slots.findIndex(s => s.low <= lower)
  const beforeGap = i => i >= 0 && (firstGap === -1 || i < firstGap)
  const touch = i => i < 0 ? firstGap === -1 ? 'no-hit' : 'unknown'
    : { observedMs: slots[i].startMs, firstProven: beforeGap(i) }
  const open = slots.findIndex(s => 'open' in s)
  const hits = { upper: touch(u), lower: touch(l), provisionalOpen: firstGap >= 0 && firstGap < open }
  if (firstGap !== -1 && !beforeGap(u) && !beforeGap(l)) return { ...hits, first: 'unknown', reason: 'missing-coverage' }
  if (u === -1 && l === -1) return { ...hits, first: 'neither' }
  if (u === l) return { ...hits, first: 'unknown', reason: 'same-slot' }
  return { ...hits, first: l === -1 || (u !== -1 && u < l) ? 'upper' : 'lower' }
}

function verifyAll(state, expected) {
  assert.equal(state.firstMs, expected.first)
  assert.equal(state.frontierMs, expected.cursor.closedBeforeMs)
  assert.equal(state.detail.now.inspection.first, 'lower')
  assert.equal(state.detail.seen.inspection.first, 'upper')
  assert.equal(state.detail.changes.length, 1)
  state.clearPin()
  for (const duration of [MINUTE, 5 * MINUTE, 15 * MINUTE]) {
    state.setTimeframe(duration)
    const length = duration / SECOND
    for (let i = 0; i < expected.slots.length; i += length) {
      const slots = expected.slots.slice(i, i + length)
      const startMs = slots[0].startMs
      const bar = referenceBar(slots)
      const coverage = slots.some(s => s.missing) ? 'incomplete' : 'complete'
      assert.deepEqual(state.bucket(startMs), { startMs, bar, state: coverage, truncated: false })
      const upper = bar.open + 1
      const lower = bar.open - 1
      assert.deepEqual(state.inspect(startMs, upper, lower), referenceInspection(slots, upper, lower))
      assert.deepEqual(state.detail.now.cursor, expected.cursor)
      assert.deepEqual(state.detail.now.slots, slots)
    }
  }
}

function runRecovery() {
  const server = createReplay({ fromMs: FOCUS - 42 * MINUTE })
  const initial = server.snapshot()
  const log = []
  let recoveries = 0
  const uninterrupted = new ChartState({ timeframeMs: MINUTE })
  const recovering = new ChartState({ timeframeMs: MINUTE, onResync() { recoveries++ } })
  const live = uninterrupted.setSeries(SERIES)
  const interrupted = recovering.setSeries(SERIES)
  assert.ok(live.setHistory(initial) && interrupted.setHistory(initial))
  for (const state of [uninterrupted, recovering]) {
    state.inspect(FOCUS, 101, 99)
    state.pin()
    state.fit(18)
    state.pan(150, 600)
  }
  const viewport = recovering.viewport
  function issue(event = server.advance()) {
    log.push(event)
    live.push(event)
    return event
  }
  for (let i = 0; i < 41; i++) interrupted.push(issue())
  interrupted.push(log[0])
  const late = issue()
  const jumped = issue()
  assert.deepEqual([late.seq, jumped.seq], [42, 43])
  const frontier = recovering.frontierMs
  interrupted.push(jumped)
  interrupted.push(late)
  interrupted.disconnected()
  assert.equal(recoveries, 1)
  assert.equal(recovering.frontierMs, frontier)
  assert.equal(recovering.status.state, 'stale')
  const resumed = recovering.setSeries(SERIES)
  assert.ok(resumed.setHistory(server.snapshot()))
  assert.equal(interrupted.setHistory(server.snapshot()), false)
  for (let i = 0; i < 37; i++) resumed.push(issue())
  resumed.disconnected()
  assert.equal(recoveries, 2)
  const frozen = recovering.detail
  const oldFrontier = recovering.frontierMs
  const correction = issue(server.revise())
  resumed.push(correction)
  live.push(server.revise())
  for (let i = 0; i < 40; i++) issue()
  const full = server.snapshot()
  const partial = { ...full, fromMs: full.closedBeforeMs - 30 * SECOND, slots: full.slots.slice(-30) }
  const attempt = recovering.setSeries(SERIES)
  assert.equal(attempt.setHistory(partial), false)
  assert.equal(attempt.setHistory(full), false)
  assert.equal(recoveries, 3)
  assert.equal(recovering.status.state, 'stale')
  assert.equal(recovering.detail, frozen)
  assert.equal(recovering.frontierMs, oldFrontier)
  assert.deepEqual(recovering.viewport, viewport)
  const success = recovering.setSeries(SERIES)
  assert.equal(success.setHistory(full), true)
  assert.equal(recovering.status.state, 'live')
  assert.deepEqual(recovering.viewport, viewport)
  assert.deepEqual(recovering.detail.seen, frozen.seen)
  const expected = reference(initial, log)
  assert.equal(expected.slots.length, 2_700)
  assert.equal(expected.cursor.seq, 121)
  for (const state of [uninterrupted, recovering]) verifyAll(state, expected)
  return expected
}

test('43 before 42, offline correction, atomic full recovery and uninterrupted replay match a log fold twice', () => {
  assert.deepEqual(runRecovery(), runRecovery())
})

test('a new epoch can reset sequence only on a fresh full snapshot and never move the frontier back', () => {
  const server = createReplay({ fromMs: FOCUS - 42 * MINUTE })
  const initial = server.snapshot()
  const state = new ChartState({ timeframeMs: MINUTE })
  const first = state.setSeries(SERIES)
  assert.ok(first.setHistory(initial))
  const log = Array.from({ length: 41 }, () => server.advance())
  log.forEach(event => first.push(event))
  state.inspect(FOCUS, 101, 99)
  state.pin()
  const before = state.frontierMs
  const wrong = { ...server.advance(), epoch: '2', seq: 0 }
  first.push(wrong)
  assert.equal(state.status.state, 'stale')
  assert.equal(state.frontierMs, before)
  assert.equal(state.setSeries(SERIES).setHistory({ ...initial, epoch: '2' }), false)
  assert.equal(state.setSeries(SERIES).setHistory({ ...server.snapshot(), seq: 40 }), false)
  const next = state.setSeries(SERIES)
  assert.ok(next.setHistory({ ...server.snapshot(), epoch: '2', seq: 0 }))
  log.push(wrong)
  const event = { ...server.revise(), epoch: '2', seq: 1 }
  next.push(event)
  log.push(event)
  assert.equal(state.detail.now.cursor.epoch, '2')
  assert.equal(state.detail.now.cursor.seq, 1)
  for (let seq = 2; seq <= 79; seq++) {
    const change = { ...server.advance(), seq, epoch: '2' }
    next.push(change)
    log.push(change)
  }
  const at = FOCUS - 15_000
  for (const slot of [{ startMs: at, missing: true }, { startMs: at - SECOND, empty: true }]) {
    const change = { ...log.at(-1), seq: log.at(-1).seq + 1, slot }
    next.push(change)
    log.push(change)
  }
  verifyAll(state, reference(initial, log))
})
