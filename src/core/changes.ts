import { DAY, DURATIONS, ticks, type Data } from './data.js'
import { sameSlot } from './inspections.js'
import { MINUTE } from './measure.js'
import { groupStart } from './scales.js'
import type { Bar, Bucket, CandleChange, ChangeValue, Evidence, Slot, Snapshot } from './types.js'

type Groups<T> = Map<number, Map<number, T>>
type Before = {
  first: number | null
  liveFirst: number | null
  parents: Groups<Bucket>
  slots: Slot[]
}
type Difference = Pick<CandleChange, 'startMs' | 'durationMs' | 'before' | 'after' | 'kind'>

function equivalent(old: Slot, raw: Slot, tickSize: number): boolean {
  if ('open' in old && 'open' in raw && old.partialStart !== raw.partialStart) return false
  if (sameSlot(old, raw)) return true
  // Input may use a decimal or the computed tick product for the same price.
  return 'open' in old && 'open' in raw && old.volume === raw.volume
    && (['open', 'high', 'low', 'close'] as const).every(key => ticks(old[key], tickSize) === ticks(raw[key], tickSize))
}

// Only revisions to accepted observations need sub-minute comparisons.
// A published history refresh or a newly arriving slot cannot revise them.
function captureSlot(data: Data, previous: Before, slot: Slot): void {
  previous.slots.push(slot)
  for (const duration of DURATIONS) {
    if (duration >= MINUTE) break
    if (duration % data.series.baseMs) continue
    const start = groupStart(slot.startMs, duration)
    let parents = previous.parents.get(duration)
    if (!parents) previous.parents.set(duration, parents = new Map())
    if (!parents.has(start)) parents.set(start, data.liveBucket(start, duration)!)
  }
}

/** The store replaces minute aggregates rather than mutating them. Retain
 * just their references for a commit. A push needs at most one per timeframe. */
export function capture(data: Data, touchedMs?: number): Before {
  const first = data.recentFirstMs
  const liveFirst = data.firstMs
  const parents: Groups<Bucket> = new Map()
  const slots: Slot[] = []
  const before = { first, liveFirst, parents, slots }
  // Before validation, even an apparent timestamp may be an arbitrary JSON
  // value. Leave bad mutations to Data.push, which ignores retransmits first.
  if (touchedMs !== undefined && !Number.isSafeInteger(touchedMs)) return before
  if (first !== null) {
    for (const duration of DURATIONS) {
      if (duration < MINUTE || duration % data.series.baseMs !== 0) continue
      const groups = new Map<number, Bucket>()
      const start = groupStart(touchedMs ?? first, duration)
      const end = touchedMs === undefined ? data.displayFrontierMs! : start + duration
      for (let t = start; t < end; t += duration) {
        const bucket = data.bucket(t, duration)
        if (bucket) groups.set(t, bucket)
      }
      parents.set(duration, groups)
    }
    if (touchedMs !== undefined) {
      const slot = data.read(touchedMs)
      if (slot) captureSlot(data, before, slot)
    }
  }
  return before
}

/** Compare overlapping accepted slots before replacement. Keep only possible
 * differences, then read canonical after-values only if validation succeeds.
 * At the same epoch and sequence the frontier may advance, but previously
 * accepted overlapping contents must still match. */
export function captureSnapshot(data: Data, snapshot: Snapshot): Before | null {
  if (!snapshot || !Number.isSafeInteger(snapshot.fromMs) || !Array.isArray(snapshot.slots)
    || snapshot.slots.length > DAY / data.series.baseMs) return null
  const old = data.cursor
  const before = capture(data)
  if (!old) return before
  const sameCursor = old.epoch === snapshot.epoch && old.seq === snapshot.seq
  for (const raw of snapshot.slots) {
    if (!raw || typeof raw !== 'object' || !Number.isSafeInteger(raw.startMs)) return null
    const slot = data.read(raw.startMs)
    if (!slot || equivalent(slot, raw, data.series.tickSize)) continue
    if (sameCursor) return null
    captureSlot(data, before, slot)
  }
  return before
}

function value(slot: Slot): ChangeValue {
  if ('empty' in slot) return 'empty'
  if ('missing' in slot) return 'missing'
  const { startMs, ...bar } = slot
  return bar
}

function prices(bar: Bar, partialStart?: true, volume: number | null = bar.volume): ChangeValue {
  const result: ChangeValue = { ...bar, volume }
  if (partialStart) result.partialStart = true
  return result
}

function aggregate(bucket: Bucket): ChangeValue {
  if (!bucket.bar) return bucket.state === 'complete' ? 'empty' : 'missing'
  return prices(bucket.bar, bucket.partialStart, bucket.history === 'only' ? null : bucket.bar.volume)
}

function equal(a: ChangeValue, b: ChangeValue): boolean {
  return a === b || (typeof a === 'object' && typeof b === 'object' && a.partialStart === b.partialStart && a.open === b.open
    && a.high === b.high && a.low === b.low && a.close === b.close && a.volume === b.volume)
}

function observationBar(evidence: Evidence): ChangeValue {
  if (evidence.bar) return prices(evidence.bar, evidence.partialStart)
  return evidence.slots.some(slot => 'missing' in slot) ? 'missing' : 'empty'
}

/** A pinned interval always compares live observations, even when a published
 * candle supplies the display prices. Both versions have identical UTC bounds
 * and their slots are chronological, including after an unordered recovery. */
export function observationChange(previous: Evidence, next: Evidence, durationMs: number,
  via: 'stream' | 'recovery'): CandleChange | null {
  let first = -1
  let count = 0
  for (let i = 0; i < previous.slots.length; i++) {
    if (sameSlot(previous.slots[i]!, next.slots[i]!)) continue
    if (first === -1) first = i
    count++
  }
  if (first === -1) return null
  const before = previous.slots[first]!
  const parentBefore = observationBar(previous)
  const parentAfter = observationBar(next)
  return {
    startMs: before.startMs, durationMs, via, count,
    before: value(before), after: value(next.slots[first]!),
    kind: 'missing' in before ? 'backfill' : 'correction',
    parentBefore, parentAfter, parentUnchanged: equal(parentBefore, parentAfter), beforePin: false,
  }
}

/** Latest accepted difference per retained interval. A multi-change snapshot
 * has no arrival order, so its earliest affected UTC slot represents the set. */
export class Changes {
  readonly #groups: Groups<CandleChange> = new Map(DURATIONS.map(duration => [duration, new Map()]))
  #atPin: CandleChange | null = null

  pin(startMs: number, duration: number): void {
    this.#atPin = this.#groups.get(duration)?.get(startMs) ?? null
  }

  release(): void { this.#atPin = null }

  get(startMs: number, duration: number): CandleChange | null {
    const record = this.#groups.get(duration)?.get(startMs)
    return record ? { ...record, beforePin: record === this.#atPin } : null
  }

  commit(data: Data, prior: Before, via: CandleChange['via']): void {
    const first = data.recentFirstMs
    if (first === null || prior.first === null) return
    if (prior.first < first) {
      for (const [duration, groups] of this.#groups) {
        if (duration < MINUTE || !groups.size) continue
        if (first - prior.first >= 2 * DAY) groups.clear()
        else for (let t = groupStart(prior.first, duration); t <= first; t += duration) {
          const record = groups.get(t)
          if (record && record.startMs < first) groups.delete(t)
        }
      }
    }
    const expired = prior.liveFirst !== null && data.firstMs! > prior.liveFirst
    if (expired) {
      // Retained OHLC can outlive the observations it replaced. Retire old
      // quote comparisons, including parent prices that used those slots.
      const end = Math.min(data.firstMs!, prior.liveFirst! + DAY)
      for (const [duration, groups] of this.#groups) {
        if (!groups.size) continue
        const from = duration < MINUTE ? prior.liveFirst! : Math.max(first, prior.liveFirst!)
        for (let t = groupStart(from, duration); t < end; t += duration) {
          const record = groups.get(t)
          if (record && (record.via !== 'history' || [record.parentBefore, record.parentAfter]
            .some(value => typeof value === 'object' && value.volume !== null))) groups.delete(t)
        }
      }
    }
    const changed = new Set<CandleChange>()
    const record = (diff: Difference, display = true) => {
      for (const [duration, previous] of prior.parents) {
        if (duration < MINUTE ? diff.durationMs >= MINUTE : !display) continue
        const start = groupStart(diff.startMs, duration)
        const parent = previous.get(start)
        if (!parent) continue
        const groups = this.#groups.get(duration)!
        const current = groups.get(start)
        if (current && changed.has(current)) {
          current.count++
          if (diff.startMs < current.startMs) Object.assign(current, diff)
        } else {
          const next = data.bucket(start, duration)
          if (!next) continue
          const parentBefore = aggregate(parent)
          const parentAfter = aggregate(next)
          const change = {
            ...diff, via, count: 1, parentBefore, parentAfter,
            parentUnchanged: equal(parentBefore, parentAfter), beforePin: false,
          }
          groups.set(start, change)
          changed.add(change)
        }
      }
    }
    // A change of source is one minute-level transition. Comparing a live
    // second directly to an OHLC history bar would manufacture a correction.
    const minutes = prior.parents.get(MINUTE)
    if (minutes) for (const [startMs, old] of minutes) {
      if (startMs < first) continue
      // Falling back to published prices through expiry is not a correction.
      if (expired && startMs < data.firstMs! && startMs + MINUTE > prior.liveFirst!) continue
      const next = data.bucket(startMs, MINUTE)
      if (!next || (!old.history && !next.history)) continue
      const before = aggregate(old)
      const after = aggregate(next)
      const switchSource = !!old.history !== !!next.history
      if (!switchSource && equal(before, after)) continue
      const kind = switchSource && (old.bar && next.bar || via !== 'history') ? 'source-change'
        : before === 'missing' ? 'backfill' : 'history-refresh'
      record({ startMs, durationMs: MINUTE, before, after, kind })
    }
    for (const old of prior.slots) {
      const { startMs } = old
      const next = data.read(startMs)
      if (!next || sameSlot(old, next)) continue
      const minute = groupStart(startMs, MINUTE)
      // A published minute can mask the observation on minute charts only.
      const display = startMs >= first && !minutes?.get(minute)?.history && !data.bucket(minute, MINUTE)?.history
      record({
        startMs, durationMs: data.series.baseMs, before: value(old), after: value(next),
        kind: 'missing' in old ? 'backfill' : 'correction',
      }, display)
    }
  }
}
