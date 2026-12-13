import type { Data } from './data.js'
import { endpoint, MINUTE, readCandle, summarizeMinutes } from './measure.js'
import type { BreakoutSummary, Bucket, MagnifiedCandle, MagnifiedMinute, MagnifiedSecond } from './types.js'

const SECOND = 1_000

export function supportsMagnifier(duration: number, baseMs: number): boolean {
  return (duration === 5 * MINUTE || duration === 15 * MINUTE) && MINUTE % baseMs === 0
}

/** A published minute cannot advance the live frontier or restore expired
 * observations. Classify its edges on the provider clock alone. */
export function recordedSeconds(data: Data, startMs: number): MagnifiedSecond[] | null {
  if (data.series.baseMs !== SECOND || !Number.isSafeInteger(startMs) || startMs % MINUTE
    || !data.liveBucket(startMs, MINUTE)?.bar) return null
  const minute = data.bucket(startMs, MINUTE)
  if (!minute?.bar || minute.state === 'forming') return null
  const slots: MagnifiedSecond[] = []
  for (let t = startMs; t < startMs + MINUTE; t += SECOND) {
    const slot = data.read(t)
    if (slot) slots.push(slot)
    else if (t >= data.cursor!.closedBeforeMs) slots.push({ startMs: t, pending: true })
    else if (t >= data.liveOriginMs! && t < data.firstMs!) slots.push({ startMs: t, expired: true })
    else slots.push({ startMs: t, missing: true })
  }
  return slots
}

// Live aggregates are replaced on correction, recovery and retention.
// Reuse just their counts across redraws, never a second copy of the prices.
type Counts = NonNullable<MagnifiedMinute['seconds']>
const coverage = new WeakMap<Bucket, Counts>()

function secondCoverage(data: Data, startMs: number): Counts | null {
  if (data.series.baseMs !== SECOND) return null
  const live = data.liveBucket(startMs, MINUTE)
  if (!live?.bar) return null
  let counts = coverage.get(live)
  if (!counts) {
    const slots = recordedSeconds(data, startMs)
    if (!slots) return null
    counts = { priced: 0, missing: 0, empty: 0, pending: 0, expired: 0 }
    for (const slot of slots) {
      if ('pending' in slot) counts.pending++
      else if ('expired' in slot) counts.expired++
      else if ('missing' in slot) counts.missing++
      else if ('empty' in slot) counts.empty++
      else counts.priced++
    }
    coverage.set(live, counts)
  }
  return { ...counts }
}

function countLevel(level: NonNullable<MagnifiedCandle['level']>, minute: MagnifiedMinute): void {
  const { bar, kind, provisionalClose } = minute
  // Verified empties can neither touch nor close beyond the line.
  if (kind === 'empty') return
  const up = level.direction === 'up'
  if (bar && (up ? bar.high >= level.price : bar.low <= level.price)) level.reached++
  else if (kind !== 'complete') level.unknownReach++
  if (!bar || provisionalClose) level.unknownClose++
  else if (up ? bar.close > level.price : bar.close < level.price) level.closedBeyond++
}

/** A read-only view of the same reconciled minutes as range measurement.
 * Neither the displayed timeframe nor pending quotes select the evidence. */
export function magnify(data: Data, startMs: number, duration: number, earliest: number,
  breakout: BreakoutSummary | null): MagnifiedCandle | null {
  if (!supportsMagnifier(duration, data.series.baseMs) || !Number.isSafeInteger(startMs) || startMs % duration) return null
  const parent = data.bucket(startMs, duration)
  if (!parent || parent.state === 'forming') return null
  const endMs = startMs + duration
  const minutes: MagnifiedMinute[] = []
  const level = breakout && {
    price: breakout.level, direction: breakout.direction, reached: 0, closedBeyond: 0, unknownReach: 0, unknownClose: 0,
  }
  summarizeMinutes(data, startMs, endMs, false, earliest, (t, bucket, kind) => {
    if (kind === 'forming') return
    const bar = bucket?.bar
    const minute: MagnifiedMinute = {
      startMs: t, bar: bar ? { ...bar } : null, kind: kind ?? 'complete',
      source: bucket?.history ? 'history' : bar ? 'live' : 'none', stale: !!bucket?.stale,
      high: !!bar && bar.high === parent.bar?.high, low: !!bar && bar.low === parent.bar?.low,
      provisionalOpen: !!bar && endpoint(data, bucket, true) === null,
      provisionalClose: !!bar && endpoint(data, bucket, false) === null,
      seconds: bar ? secondCoverage(data, t) : null,
    }
    if (bucket?.partialStart) minute.partialStart = true
    if (level) countLevel(level, minute)
    minutes.push(minute)
  })
  // A live child can still be forming when other published minutes extend
  // the displayed frontier past the parent. Match ordinary inspection here.
  if (minutes.length !== duration / MINUTE) return null
  function adjacent(t: number): number | null {
    const candle = readCandle(data, t, duration, false, earliest, null)
    return candle && !candle.forming ? t : null
  }
  return {
    startMs, endMs, bar: parent.bar && { ...parent.bar }, minutes, level,
    previousMs: adjacent(startMs - duration), nextMs: adjacent(endMs),
  }
}
