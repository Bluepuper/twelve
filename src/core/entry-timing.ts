import { priceFromTicks, ticks, type Data, type TickLimits } from './data.js'
import { endpoint, MINUTE } from './measure.js'
import type { Bar, Bucket, EntryTimingCell, EntryTimingSummary, RangeSummary } from './types.js'

type Decision = Omit<EntryTimingCell, 'startMs' | 'open'>
type Levels = { upper: number, lower: number, limits: TickLimits | null }

// A correction replaces its minute bucket even when the OHLC stays the
// same. Reuse finer evidence only for the same bucket and pair of levels.
const scans = new WeakMap<Bucket, { upper: number, lower: number, event: Decision | null }>()

function unknown(reason: Decision['reason'], evidenceMs: number, resolutionMs = MINUTE): Decision {
  return { outcome: 'unknown', reason, evidenceMs, resolutionMs }
}

function touch(bar: Bar, upper: number, lower: number, evidenceMs: number, resolutionMs: number): Decision | null {
  const up = bar.high >= upper
  const down = bar.low <= lower
  if (!up && !down) return null
  // An opening price is first even when the interval later spans both
  // boundaries. An inside open gives no order for the two extremes.
  if (up && down && lower < bar.open && bar.open < upper) return unknown('same-slot', evidenceMs, resolutionMs)
  const outcome = !down || bar.open >= upper ? 'upper' : 'lower'
  return { outcome, reason: 'touch', evidenceMs, resolutionMs }
}

/** A null result proves this minute cannot change any earlier start's outcome. */
function firstEvent(data: Data, startMs: number, minute: Bucket | null, levels: Levels): Decision | null {
  const { upper, lower } = levels
  if (!minute) return unknown(startMs >= data.displayFrontierMs! ? 'forming' : 'gap', startMs)
  const { bar } = minute
  // Published OHLC owns the entire minute, including ties. Sparse overlapping
  // observations cannot establish the order of its extrema.
  if (minute.history) return touch(bar!, upper, lower, startMs, MINUTE)
  if (minute.state === 'complete' && (!bar || (bar.high < upper && bar.low > lower))) return null
  if (minute.partialStart || (!bar && minute.state !== 'forming')) return unknown('gap', startMs)

  const cached = scans.get(minute)
  if (cached?.upper === upper && cached.lower === lower) return cached.event
  const event = scan(data, startMs, levels)
  scans.set(minute, { upper, lower, event })
  return event
}

function scan(data: Data, startMs: number, { upper, lower, limits }: Levels): Decision | null {
  // Only the prefix through the first touch needs proof. A later hole or
  // pending slot in this very minute cannot undo an earlier observation.
  const { baseMs } = data.series
  const frontier = data.cursor!.closedBeforeMs
  for (let t = startMs; t < startMs + MINUTE; t += baseMs) {
    if (t >= frontier) return unknown('forming', t, baseMs)
    const slot = data.readCandidate(t, limits)
    if (slot === 'gap') return unknown('gap', t, baseMs)
    if (!slot) continue
    const result = touch(slot, upper, lower, t, baseMs)
    if (result) return result
  }
  return null
}

export function entryTiming(data: Data, range: RangeSummary, upperPrice: number, lowerPrice: number): EntryTimingSummary {
  const tick = data.series.tickSize
  const up = ticks(upperPrice, tick)
  const down = ticks(lowerPrice, tick)
  if (up === null || down === null) throw new RangeError('Enter two prices on the series tick.')
  const upper = priceFromTicks(up, tick)
  const lower = priceFromTicks(down, tick)
  if (upper <= lower) throw new RangeError('Upper must be greater than lower.')

  // Tick prices are monotone, but neighboring ticks can round to the same
  // number. Only skip interior bars when both inner neighbors are distinct.
  const distinct = priceFromTicks(up - 1, tick) < upper && priceFromTicks(down + 1, tick) > lower
  const levels = { upper, lower, limits: distinct ? { highTicks: up, lowTicks: down } : null }

  const { startMs, endMs, gaps } = range
  const cells: EntryTimingCell[] = []
  let gapIndex = gaps.length - 1
  let first: Decision = { outcome: 'neither', reason: 'no-touch', evidenceMs: null, resolutionMs: null }
  // One backward pass. Carry the first event of [t, endMs) independently
  // of whether t itself is an eligible start. A verified empty minute lacks
  // an open but passes the next event straight through to earlier starts.
  for (let t = endMs - MINUTE; t >= startMs; t -= MINUTE) {
    while (gapIndex >= 0 && gaps[gapIndex]!.startMs > t) gapIndex--
    const gap = gaps[gapIndex]
    const expired = gap?.kind === 'expired' && t < gap.endMs
    const minute = data.bucket(t, MINUTE)
    const event = expired ? unknown('expired', t) : firstEvent(data, t, minute, levels)
    if (event) first = event
    const open = !expired && minute?.bar ? endpoint(data, minute, true) : null
    let result = first
    if (open === null) {
      if (event?.reason !== 'expired' && event?.reason !== 'forming') {
        result = unknown(minute?.bar ? 'provisional-open' : 'missing-open', t)
      }
    } else if (open <= lower || open >= upper) {
      result = { outcome: 'ineligible', reason: 'outside', evidenceMs: t, resolutionMs: MINUTE }
    }
    cells.push({ startMs: t, open, ...result })
  }
  return { startMs, endMs, upper, lower, cells: cells.reverse() }
}
