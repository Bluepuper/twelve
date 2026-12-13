import { priceFromTicks, ticks, type Data } from './data.js'
import { endpoint, MINUTE } from './measure.js'
import type { BreakoutAttempt, BreakoutDirection, BreakoutSummary, RangeSummary } from './types.js'

// Null test results mean a gap could change the answer. A null minute is
// still forming. A verified empty minute cannot reach a level or supply a close.
type Test = { before: boolean | null, reached: boolean | null, beyond: boolean | null }

function hold(second?: Test | null, third?: Test | null): BreakoutAttempt['outcome'] {
  // Either known failure disproves a three-close hold, even across a gap.
  if (second?.beyond === false || third?.beyond === false) return 'failed'
  if (second?.beyond === null || third?.beyond === null) return 'unknown'
  return second && third ? 'held' : 'pending'
}

export function breakout(data: Data, range: RangeSummary, price: number, direction: BreakoutDirection): BreakoutSummary {
  if (direction !== 'up' && direction !== 'down') throw new RangeError('Choose an upward or downward breakout.')
  const tick = data.series.tickSize
  const units = ticks(price, tick)
  if (units === null) throw new RangeError('Enter a breakout level on a price tick.')
  const level = priceFromTicks(units, tick)
  const { startMs, endMs } = range
  const up = direction === 'up'
  const frontier = data.displayFrontierMs!
  const minutes: (Test | null)[] = []
  for (let t = startMs - MINUTE; t < endMs; t += MINUTE) {
    const minute = data.bucket(t, MINUTE)
    if (t + MINUTE > frontier || minute?.state === 'forming') {
      minutes.push(null)
      continue
    }
    const bar = minute?.bar
    const complete = !!minute?.history || minute?.state === 'complete'
    const close = bar ? endpoint(data, minute, false) : null
    const hit = bar && (up ? bar.high >= level : bar.low <= level)
    minutes.push({
      before: close === null ? (complete ? false : null) : up ? close < level : close > level,
      reached: hit ? true : complete ? false : null,
      beyond: close === null ? null : up ? close > level : close < level,
    })
  }

  let confirmed = 0, held = 0, unknownMinutes = 0
  const attempts: BreakoutAttempt[] = []
  for (let i = 1; i < minutes.length; i++) {
    const current = minutes[i]
    const before = minutes[i - 1]?.before
    if (!current || current.reached === false || before === false) continue
    if (!before || !current.reached) {
      unknownMinutes++
      continue
    }
    const outcome = current.beyond === null ? 'unknown' : !current.beyond ? 'unconfirmed'
      : hold(minutes[i + 1], minutes[i + 2])
    if (current.beyond) confirmed++
    if (outcome === 'held') held++
    attempts.push({ startMs: startMs + (i - 1) * MINUTE, confirmed: current.beyond, outcome })
  }
  return { startMs, endMs, level, direction, approaches: attempts.length, confirmed, held, unknownMinutes, attempts }
}
