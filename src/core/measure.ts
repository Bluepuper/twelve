import { ticks, type Data } from './data.js'
import type { QuotePreview } from './quote-preview.js'
import type {
  Bucket, CandleChange, CandleSummary, Coverage, Drawdown, PricePoint, RangeGap, RangeSummary, VolumeSummary,
} from './types.js'

export const MINUTE = 60_000
type Kind = RangeGap['kind'] | null
type Visit = (time: number, minute: Bucket | null, kind: Kind, expiredStart: number, expiredEnd: number) => void

export function boundary(ms: number, data: Data | null): void {
  if (!data || MINUTE % data.series.baseMs !== 0) throw new RangeError('Choose a series with minute-compatible observations.')
  if (!Number.isSafeInteger(ms) || Math.abs(ms) > 8.64e15 || ms % MINUTE !== 0) {
    throw new RangeError('Choose a UTC minute boundary.')
  }
}

function counts(expected: number): Coverage {
  return { expected, priced: 0, empty: 0, missing: 0, partial: 0, expired: 0, forming: 0, history: 0, live: 0 }
}

/** Ordinary candle reads visit at most 240 cached minutes. Range and magnifier
 * visitors receive closed prices only and can check finer endpoint evidence. */
export function summarizeMinutes(data: Data, start: number, end: number, quotes: boolean, earliest: number, visit?: Visit,
  preview?: QuotePreview) {
  const expected = MINUTE % data.series.baseMs === 0 ? (end - start) / MINUTE : 0
  const coverage = counts(expected)
  const volume: VolumeSummary = { unit: quotes ? 'quotes' : 'volume', value: null, minutes: 0, partial: false }
  // Ordinary inspection can see an unpriced gap before a pending quote.
  // A measurement never receives the preview and uses accepted data only.
  const frontier = Math.max(data.displayFrontierMs ?? -Infinity, preview?.last(MINUTE) ?? -Infinity)
  const first = data.displayFirstMs ?? -Infinity
  const origin = data.liveOriginMs
  let stale = false
  for (let t = start; expected && t < end; t += MINUTE) {
    const minute = (preview ?? data).bucket(t, MINUTE)
    const forming = t + MINUTE > frontier || minute?.state === 'forming'
    const bar = minute?.bar
    const history = !!minute?.history
    // The history adapter drops a whole bar when a sub-minute cutoff
    // intersects it. Finer data may still retain a usable suffix instead.
    const edge = Math.min(first, t + MINUTE)
    let expiredStart = t
    let expiredEnd = t < edge && (t < data.retentionStartMs || earliest < edge) ? edge : t
    // Compact history can span the live cutoff. A published minute still has
    // prices. Otherwise distinguish lost observations from never-seen holes.
    if (!history && origin !== null && origin < t + MINUTE && data.firstMs! > Math.max(t, origin)) {
      if (expiredEnd === t) expiredStart = Math.max(t, origin)
      expiredEnd = Math.max(expiredEnd, Math.min(t + MINUTE, data.firstMs!))
    }
    const kind: Kind = expiredEnd === t + MINUTE ? 'expired' : forming ? 'forming'
      : !bar ? minute?.state === 'complete' ? 'empty' : 'missing'
      : !history && minute?.state !== 'complete' ? 'partial' : null
    if (kind) coverage[kind]++
    if (bar && (!forming || !visit)) {
      coverage.priced++
      if (history) {
        coverage.history++
        stale ||= !!minute.stale
      } else coverage.live++
    }
    // History OHLC carries no volume. A verified empty minute has known zero.
    if (!history && (kind === 'empty' || (bar && (!forming || !visit)))) {
      volume.value = (volume.value ?? 0) + (bar?.volume ?? 0)
      volume.minutes++
    }
    if (visit) visit(t, forming || t + MINUTE <= first ? null : minute, kind, expiredStart, expiredEnd)
  }
  volume.partial = volume.minutes < expected || coverage.partial > 0 || coverage.forming > 0
  return { coverage, volume, stale }
}

// Seconds are inspected in units of the actual observation resolution. No
// part of a published minute can establish a price or close a pending slot.
function summarizeSlots(data: Data, bucket: Bucket, endMs: number, quotes: boolean, preview?: QuotePreview) {
  const { baseMs } = data.series
  const coverage = counts((endMs - bucket.startMs) / baseMs)
  const receipts = preview?.receiptTime
  const frontier = receipts ? preview.last(baseMs)!
    : Math.max(data.cursor?.closedBeforeMs ?? -Infinity, preview?.last(baseMs) ?? -Infinity)
  for (let t = bucket.startMs; t < endMs; t += baseMs) {
    const slot = receipts ? null : data.read(t)
    const pending = preview?.hasSlot(t)
    const forming = t + baseMs > frontier || (!receipts && pending)
    if (forming) coverage.forming++
    if (pending) coverage.priced++
    else if (forming) continue
    else if (!receipts && !slot && data.liveOriginMs !== null && t >= data.liveOriginMs && t < data.firstMs!) coverage.expired++
    else if (!slot || 'missing' in slot) coverage.missing++
    else if ('empty' in slot) coverage.empty++
    else coverage.priced++
  }
  coverage.live = coverage.priced
  const volume: VolumeSummary = {
    unit: quotes ? 'quotes' : 'volume', minutes: 0,
    value: bucket.bar?.volume ?? (coverage.empty ? 0 : null),
    partial: coverage.forming > 0 || coverage.priced + coverage.empty < coverage.expected,
  }
  return { coverage, volume, stale: false }
}

export function readCandle(data: Data, startMs: number, duration: number, quotes: boolean, earliest: number,
  change: CandleChange | null, preview?: QuotePreview): CandleSummary | null {
  const bucket = (preview ?? data).bucket(startMs, duration)
  if (!bucket) return null
  const endMs = startMs + duration
  const { coverage, volume, stale } = duration < MINUTE ? summarizeSlots(data, bucket, endMs, quotes, preview)
    : summarizeMinutes(data, startMs, endMs, quotes, earliest, undefined, preview)
  if (!coverage.expected) {
    // A coarse source cannot establish which individual minutes have prices.
    volume.value = bucket.bar?.volume ?? (bucket.state === 'complete' ? 0 : null)
    volume.partial = bucket.state !== 'complete'
  }
  const candle: CandleSummary = {
    startMs, endMs, bar: bucket.bar && { ...bucket.bar }, forming: bucket.state === 'forming' || coverage.forming > 0,
    source: bucket.history === 'only' ? 'history' : bucket.history === 'mixed' ? 'mixed' : bucket.bar ? 'live' : 'none',
    coverage, volume, stale, change,
  }
  if (bucket.partialStart) candle.partialStart = true
  return candle
}

// Stop on the first price or unavailable slot. Verified empties can precede
// the first price or follow the last without making that endpoint provisional.
export function endpoint(data: Data, minute: Bucket, open: boolean): number | null {
  const value = open ? minute.bar!.open : minute.bar!.close
  if (minute.history || minute.state === 'complete') return value
  if (open && minute.partialStart) return null
  const { baseMs } = data.series
  const start = minute.startMs
  for (let offset = 0; offset < MINUTE; offset += baseMs) {
    const t = open ? start + offset : start + MINUTE - baseMs - offset
    const slot = t < data.displayFirstMs! ? null : data.read(t)
    if (!slot || 'missing' in slot) return null
    if ('open' in slot) return value
  }
  return null
}

function preciseTime(data: Data, point: PricePoint | null, field: 'high' | 'low'): PricePoint | null {
  if (!point || data.bucket(point.timeMs, MINUTE)?.history) return point
  const end = point.timeMs + MINUTE
  for (let t = Math.max(point.timeMs, data.displayFirstMs!); t < end; t += data.series.baseMs) {
    const slot = data.read(t)
    if (slot && 'open' in slot && slot[field] === point.price) return { price: point.price, timeMs: t }
  }
  return point
}

type Close = PricePoint | 'empty' | null

/** Cross-multiply in integer ticks so equal percentage losses at different
 * price levels use the earliest pair even when binary division rounds apart. */
function worse(tickSize: number, peak: PricePoint, trough: PricePoint, bestPeak: PricePoint, bestTrough: PricePoint): boolean {
  const units = (point: PricePoint) => BigInt(ticks(point.price, tickSize)!)
  const delta = units(trough) * units(bestPeak) - units(bestTrough) * units(peak)
  return delta < 0n || (delta === 0n && peak.timeMs < bestPeak.timeMs)
}

function drawdown(closes: Close[], observed: boolean, tickSize: number): Drawdown | null {
  let first: PricePoint | null = null
  let highest: PricePoint | null = null
  let lowest: PricePoint | null = null
  let peak: PricePoint | null = null
  let trough: PricePoint | null = null
  let valid = false
  for (const close of closes) {
    if (!close || close === 'empty') continue
    // For a negative numerator the smallest positive denominator gives the
    // greatest loss. At zero all preceding positive prices tie.
    const preceding = close.price > 0 ? highest : close.price < 0 ? lowest : first
    if (preceding) {
      valid = true
      if (close.price < preceding.price && (!peak || !trough || worse(tickSize, preceding, close, peak, trough))) {
        peak = preceding
        trough = close
      }
    }
    if (close.price > 0) {
      first ??= close
      if (!highest || close.price > highest.price) highest = close
      if (!lowest || close.price < lowest.price) lowest = close
    }
  }
  if (!valid) return null
  const result: Drawdown = {
    peak, trough, observed, ratio: 0, recovery: 'not-needed', recoveryMs: null, durationMs: null,
  }
  if (!peak || !trough) return result
  result.ratio = trough.price / peak.price - 1
  result.recovery = 'none'
  for (let i = closes.indexOf(trough) + 1; i < closes.length; i++) {
    const close = closes[i]
    if (close === 'empty') continue
    if (!close) { result.recovery = 'unknown'; break }
    if (close.price >= peak.price) {
      result.recovery = 'recovered'
      result.recoveryMs = close.timeMs
      result.durationMs = close.timeMs - peak.timeMs
      break
    }
  }
  return result
}

export function measure(data: Data, startMs: number, endMs: number, quotes: boolean, earliest: number): RangeSummary {
  const gaps: RangeGap[] = []
  const closes: Close[] = []
  let open: number | null = null
  let close: number | null = null
  let high: PricePoint | null = null
  let low: PricePoint | null = null
  function addGap(startMs: number, endMs: number, kind: RangeGap['kind']): void {
    const last = gaps.at(-1)
    if (last?.kind === kind && last.endMs === startMs) last.endMs = endMs
    else gaps.push({ startMs, endMs, kind })
  }
  const result = summarizeMinutes(data, startMs, endMs, quotes, earliest, (t, minute, kind, expiredStart, expiredEnd) => {
    const next = t + MINUTE
    if (expiredStart > t) addGap(t, expiredStart, 'missing')
    if (expiredEnd > t) addGap(expiredStart, expiredEnd, 'expired')
    if (kind && expiredEnd < next) addGap(expiredEnd, next, kind)
    if (!minute?.bar) {
      closes.push(kind === 'empty' ? 'empty' : null)
      return
    }
    if (t === startMs) open = endpoint(data, minute, true)
    const price = endpoint(data, minute, false)
    if (next === endMs) close = price
    closes.push(price === null ? null : { price, timeMs: next })
    if (!high || minute.bar.high > high.price) high = { price: minute.bar.high, timeMs: t }
    if (!low || minute.bar.low < low.price) low = { price: minute.bar.low, timeMs: t }
  })
  return {
    startMs, endMs, ...result, gaps, open, close,
    returnRatio: open === null || open === 0 || close === null ? null : close / open - 1,
    high: preciseTime(data, high, 'high'), low: preciseTime(data, low, 'low'),
    drawdown: drawdown(closes, quotes || gaps.some(gap => gap.kind !== 'empty'), data.series.tickSize),
  }
}

export function copyRange(range: RangeSummary): RangeSummary {
  const { high, low, drawdown } = range
  return {
    ...range, volume: { ...range.volume }, coverage: { ...range.coverage },
    high: high && { ...high }, low: low && { ...low }, gaps: range.gaps.map(gap => ({ ...gap })),
    drawdown: drawdown && {
      ...drawdown, peak: drawdown.peak && { ...drawdown.peak }, trough: drawdown.trough && { ...drawdown.trough },
    },
  }
}
