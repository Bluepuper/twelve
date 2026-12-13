import { DAY, DURATIONS, priceFromTicks, ticks, type Data } from './data.js'
import { endpoint, MINUTE } from './measure.js'
import { groupStart } from './scales.js'
import type { Bar, Bucket, Quote } from './types.js'

function validTime(time: number): boolean {
  return Number.isSafeInteger(time) && Math.abs(time) < 8.64e15
}

function append(first: Bar | null | undefined, next: Bar): Bar {
  return first ? {
    open: first.open, high: Math.max(first.high, next.high), low: Math.min(first.low, next.low),
    close: next.close, volume: first.volume + next.volume,
  } : { ...next }
}

// Arrival order is chronological on each clock. Never fill skipped slots.
function trim(bars: Map<number, unknown>, beforeMs: number): number | undefined {
  for (const time of bars.keys()) {
    if (time >= beforeMs) return time
    bars.delete(time)
  }
}

type Latest = Pick<Quote, 'timestampMs' | 'receivedMs' | 'price'>

/** Provider previews belong to one connection. Receipts can survive a
 * same-series reconnect. Neither kind of price is ever committed to Data. */
export class QuotePreview {
  readonly #pending = new Map<number, { bar: Bar, partialStart: boolean }>()
  #receipts = new Map<number, Bar>()
  #firstReceipt?: number
  #latest?: Latest
  #baseline?: { receipts: Map<number, Bar>, latest?: Latest }

  constructor(private readonly data: Data) {}

  push(quote: Quote, recovering: boolean): boolean {
    if (!quote || typeof quote !== 'object' || Array.isArray(quote)) return false
    const { price, timestampMs, receivedMs, pending, cached } = quote
    const { baseMs, tickSize } = this.data.series
    const units = ticks(price, tickSize)
    if (units === null || !validTime(timestampMs) || timestampMs < (this.#latest?.timestampMs ?? -Infinity)
      || timestampMs < (this.data.cursor?.closedBeforeMs ?? -Infinity)
      || (quote.partialStart !== undefined && quote.partialStart !== true)
      || (cached !== undefined && (cached !== true || receivedMs === undefined))
      || (receivedMs !== undefined && (!validTime(receivedMs) || receivedMs < (this.#latest?.receivedMs ?? -Infinity)))) return false
    const start = groupStart(timestampMs, baseMs)
    const value = priceFromTicks(units, tickSize)
    const replay = cached && timestampMs === this.#latest?.timestampMs
      && receivedMs === this.#latest.receivedMs && value === this.#latest.price
    const observation = { open: value, high: value, low: value, close: value, volume: 1 }
    const previous = this.#pending.get(start)
    let bar: Bar
    if (pending !== undefined) {
      if (!pending || typeof pending !== 'object' || Array.isArray(pending) || pending.startMs !== start
        || 'empty' in pending || 'missing' in pending || !Number.isSafeInteger(pending.volume)
        || pending.volume < 1 || ticks(pending.close, tickSize) !== units) return false
      const open = ticks(pending.open, tickSize)
      const high = ticks(pending.high, tickSize)
      const low = ticks(pending.low, tickSize)
      if (open === null || high === null || low === null || high < Math.max(open, units)
        || low > Math.min(open, units)) return false
      bar = {
        open: priceFromTicks(open, tickSize), high: priceFromTicks(high, tickSize),
        low: priceFromTicks(low, tickSize), close: value, volume: pending.volume,
      }
    } else bar = replay ? previous?.bar ?? observation : append(previous?.bar, observation)
    // One shallow copy per recovery. Bar updates replace values, so even a
    // provisional jump beyond retention cannot erase prior receipt prices.
    if (recovering && !this.#baseline) {
      this.#baseline = { receipts: this.#receipts, latest: this.#latest }
      this.#receipts = new Map(this.#receipts)
    }
    this.#pending.set(start, { bar, partialStart: !!(previous?.partialStart || quote.partialStart) })
    trim(this.#pending, start + baseMs - DAY)
    this.#latest = { timestampMs, receivedMs, price: value }
    if (receivedMs === undefined) this.#receipts.clear()
    else if (!replay) {
      // A cached provider aggregate has only one known receipt timestamp.
      const at = groupStart(receivedMs, baseMs)
      this.#receipts.set(at, append(this.#receipts.get(at), observation))
      this.#firstReceipt = trim(this.#receipts, at + baseMs - DAY)
    }
    return true
  }

  closeBefore(endMs: number): void {
    this.#baseline = undefined
    trim(this.#pending, endMs)
  }

  disconnect(): void {
    this.#pending.clear()
    if (this.#baseline) {
      this.#receipts = this.#baseline.receipts
      this.#firstReceipt = this.#receipts.keys().next().value
      this.#latest = this.#baseline.latest
      this.#baseline = undefined
    }
  }

  get receiptTime(): boolean { return this.#latest?.receivedMs !== undefined }

  first(duration: number): number | undefined {
    return duration < MINUTE && this.receiptTime ? this.#firstReceipt : this.#pending.keys().next().value
  }

  last(duration: number): number | null {
    if (duration < MINUTE && this.receiptTime) return this.#latest!.receivedMs!
    return this.#pending.size ? this.#latest!.timestampMs : null
  }

  get price(): number { return this.#latest!.price }

  hasSlot(startMs: number): boolean {
    return (this.data.series.baseMs < MINUTE && this.receiptTime ? this.#receipts : this.#pending).has(startMs)
  }

  bucket(startMs: number, duration: number): Bucket | null {
    const { baseMs } = this.data.series
    const receipts = duration < MINUTE && this.receiptTime
    const original = receipts ? null : this.data.bucket(startMs, duration)
    const first = this.first(duration)
    const last = this.last(duration)
    const end = startMs + duration
    if (first === undefined || last === null || startMs > last || !Number.isSafeInteger(startMs)
      || !DURATIONS.includes(duration) || duration % baseMs || startMs % duration) return original
    if (receipts) {
      if (end <= first) return null
      let bar: Bar | null = null
      let missing = false
      for (let t = startMs; t < end; t += baseMs) {
        const received = this.#receipts.get(t)
        if (received) bar = append(bar, received)
        else missing = true
      }
      const state = end > last ? 'forming' : !bar ? 'incomplete' : missing ? 'sparse' : 'complete'
      return { startMs, bar, state, truncated: startMs < first }
    }

    // A newer published row can follow an unpriced minute containing a
    // pending quote. Fold that exceptional overlap in UTC order, keeping
    // each published minute whole and preserving the later close.
    let partialStart = false
    if (original?.history && first < this.data.displayFrontierMs! && end > first) {
      if (duration === MINUTE) return original
      let bar: Bar | null = null
      let forming = false
      for (let t = startMs; t < end; t += MINUTE) {
        const minute = this.bucket(t, MINUTE)
        if (!minute?.bar) continue
        if (!bar) partialStart = !!minute.partialStart
        forming ||= !minute.history && minute.state === 'forming'
        bar = append(bar, minute.bar)
      }
      if (!forming) return original
      const result: Bucket = { ...original, bar, history: 'mixed', state: 'forming' }
      if (partialStart) result.partialStart = true
      else delete result.partialStart
      return result
    }
    const frontier = duration < MINUTE ? this.data.cursor?.closedBeforeMs : this.data.displayFrontierMs
    let bar = original?.bar
    partialStart = !!original?.partialStart
    for (let t = Math.max(startMs, first); t < end && t <= last; t += baseMs) {
      const pending = this.#pending.get(t)
      if (!pending) continue
      if (pending.partialStart && duration >= MINUTE && (!bar ||
        (original?.bar && t < startMs + MINUTE && endpoint(this.data, original, true) === null))) partialStart = true
      bar = append(bar, pending.bar)
    }
    if (!original && !bar && startMs >= (frontier ?? first) && end <= last) {
      // A price gap can be visible before any closed snapshot arrives.
      return { startMs, bar: null, state: 'incomplete', truncated: false }
    }
    if (!bar || bar === original?.bar) return original
    const result: Bucket = {
      startMs, state: 'forming', bar, truncated: original?.truncated ?? startMs < first,
    }
    if (partialStart) result.partialStart = true
    if (original?.history) {
      result.history = 'mixed'
      result.stale = original.stale
    }
    return result
  }
}
