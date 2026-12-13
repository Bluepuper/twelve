import { groupStart } from './scales.js'
import type { Bar, Bucket, Cursor, MinuteBar, MinuteHistory, Mutation, Series, Slot, Snapshot } from './types.js'

export const DAY = 86_400_000
const MINUTE = 60_000
export const DURATIONS = [MINUTE, 300_000, 900_000]
type Gap = [number, number]
type Prices = Omit<Bar, 'volume'>
const EMPTY = Symbol('empty')
const MISSING = Symbol('missing')
type StoredSlot = Bar | typeof EMPTY | typeof MISSING
export type Update = { gaps: Gap[], touchedMs?: number }

export function validSeries(series: Series, timeframeMs: number): boolean {
  return !!series && nonempty(series.symbol) && Number.isSafeInteger(series.baseMs)
    && series.baseMs >= 1_000 && timeframeMs % series.baseMs === 0
    && Number.isFinite(series.tickSize) && series.tickSize > 0
}

function nonempty(value: string): boolean {
  return typeof value === 'string' && value.trim() !== ''
}

function aligned(time: number, baseMs: number): boolean {
  return Number.isSafeInteger(time) && Math.abs(time) <= 8.64e15 && time % baseMs === 0
}

function dayOffset(time: number): number {
  const offset = time % DAY
  return offset < 0 ? offset + DAY : offset
}

function cursorOf({ symbol, epoch, seq, closedBeforeMs }: Cursor): Cursor {
  return { symbol, epoch, seq, closedBeforeMs }
}

/** Accept both decimal prices and their computed tick products. A fixed
 * fractional-tick epsilon alone cannot cover roundoff at large tick counts. */
export function ticks(price: number, tickSize: number): number | null {
  if (!Number.isFinite(price)) return null
  const scaled = price / tickSize
  const units = Math.round(scaled)
  if (!Number.isSafeInteger(units)) return null
  const tolerance = Math.min(0.0001, Math.abs(scaled) * Number.EPSILON * 4)
  if (Math.abs(scaled - units) <= tolerance || price === units * tickSize) return units
  return price === priceFromTicks(units, tickSize) ? units : null
}

function decimalPlaces(value: number): number {
  const [mantissa = '', exponent = '0'] = String(value).split('e')
  return Math.max(0, (mantissa.split('.')[1]?.length ?? 0) - Number(exponent))
}

export function priceFromTicks(units: number, tickSize: number, decimals = decimalPlaces(tickSize)): number {
  const price = units * tickSize
  return decimals <= 100 ? Number(price.toFixed(decimals)) : price
}

function addGap(gaps: Gap[], start: number, baseMs: number): void {
  const last = gaps.at(-1)
  if (last && last[1] === start) last[1] += baseMs
  else gaps.push([start, start + baseMs])
}

function validIdentity(event: Cursor, series: Series): boolean {
  return !!event && event.symbol === series.symbol && nonempty(event.epoch)
    && Number.isSafeInteger(event.seq) && event.seq >= 0
}

function normalizePrices(bar: Prices, tickSize: number): Prices | null {
  const open = ticks(bar.open, tickSize)
  const high = ticks(bar.high, tickSize)
  const low = ticks(bar.low, tickSize)
  const close = ticks(bar.close, tickSize)
  if (open === null || high === null || low === null || close === null
    || low > Math.min(open, close) || Math.max(open, close) > high) return null
  return { open, high, low, close }
}

function normalize(slot: Slot, series: Series): StoredSlot | null {
  if (!slot || typeof slot !== 'object' || Array.isArray(slot) || !aligned(slot.startMs, series.baseMs)) return null
  if ('empty' in slot || 'missing' in slot) {
    if ('open' in slot || 'high' in slot || 'low' in slot || 'close' in slot || 'volume' in slot) return null
    if ('empty' in slot) return slot.empty === true && !('missing' in slot) ? EMPTY : null
    return slot.missing === true ? MISSING : null
  }
  const volume = slot.volume
  const prices = normalizePrices(slot, series.tickSize)
  return prices && Number.isFinite(volume) && volume >= 0 ? { ...prices, volume } : null
}

/**
 * One symbol and coverage frontier. Each aligned time in the retained UTC
 * day maps to a unique position in the slot array. OHLC is stored as ticks.
 */
export class Data {
  readonly series: Series
  readonly #decimals: number
  readonly #quoteStream: boolean
  readonly #groups = new Map<number, Map<number, Bucket>>()
  readonly #displayGroups = new Map<number, Map<number, Bucket>>()
  #slots: Array<StoredSlot | undefined> = []
  #slotOrigin = 0
  #minutes = new Map<number, MinuteBar>()
  #minuteFirst: number | null = null
  #minuteEnd: number | null = null
  #latestMinute: number | null = null
  #minuteStale = false
  #origin: number | null = null
  #latest: number | null = null
  cursor: Cursor | null = null
  firstMs: number | null = null

  constructor(series: Series, quoteStream = false) {
    this.series = { ...series }
    this.#decimals = decimalPlaces(series.tickSize)
    this.#quoteStream = quoteStream
    for (const duration of DURATIONS) {
      if (duration % series.baseMs === 0) this.#groups.set(duration, new Map())
    }
  }

  get displayFrontierMs(): number | null {
    const live = this.cursor?.closedBeforeMs ?? null
    if (live === null || this.#minuteEnd === null) return live ?? this.#minuteEnd
    return Math.max(live, this.#minuteEnd)
  }

  get displayFirstMs(): number | null {
    if (this.#minuteFirst === null) return this.firstMs
    if (this.firstMs === null) return this.#minuteFirst
    const first = Math.min(this.firstMs, this.#minuteFirst)
    return Math.max(first, this.displayFrontierMs! - DAY)
  }

  get lastPriceMs(): number | null {
    if (this.#latest === null || this.#latestMinute === null) return this.#latest ?? this.#latestMinute
    // A displayed historical close covers its whole minute, including any
    // retained quote whose timestamp falls inside it.
    return this.#latest < this.#latestMinute + MINUTE ? this.#latestMinute : this.#latest
  }

  get lastPrice(): number | null {
    const t = this.lastPriceMs
    if (t === null) return null
    if (t === this.#latestMinute) return this.#minutes.get(t)!.close
    const slot = this.#slots[this.#slotIndex(t)]
    return typeof slot === 'object' ? this.#price(slot.close) : null
  }

  #slotIndex(time: number): number {
    const offset = dayOffset(time) - this.#slotOrigin
    return (offset < 0 ? offset + DAY : offset) / this.series.baseMs
  }

  #price(units: number): number {
    return priceFromTicks(units, this.series.tickSize, this.#decimals)
  }

  #bar(bar: Bar): Bar {
    return { ...this.#prices(bar), volume: bar.volume }
  }

  #prices(bar: Prices): Prices {
    return {
      open: this.#price(bar.open), high: this.#price(bar.high), low: this.#price(bar.low),
      close: this.#price(bar.close),
    }
  }

  read(startMs: number): Slot | null {
    if (!this.cursor || startMs < this.firstMs! || startMs >= this.cursor.closedBeforeMs
      || !aligned(startMs, this.series.baseMs)) return null
    const slot = this.#slots[this.#slotIndex(startMs)]
    if (slot === MISSING) return { startMs, missing: true }
    if (slot === EMPTY) return { startMs, empty: true }
    return slot ? { startMs, ...this.#bar(slot) } : null
  }

  bucket(startMs: number, duration: number): Bucket | null {
    if (this.#minutes.size) return this.#displayGroups.get(duration)?.get(startMs) ?? null
    return this.liveBucket(startMs, duration)
  }

  liveBucket(startMs: number, duration: number): Bucket | null {
    return this.#groups.get(duration)?.get(startMs) ?? null
  }

  setMinutes(history: MinuteHistory): boolean {
    if (!history || history.symbol !== this.series.symbol || MINUTE % this.series.baseMs !== 0
      || typeof history.stale !== 'boolean' || !Array.isArray(history.bars)
      || !history.bars.length || history.bars.length > DAY / MINUTE) return false
    const bars: MinuteBar[] = []
    for (const raw of history.bars) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)
        || !aligned(raw.startMs, MINUTE) || !aligned(raw.startMs + MINUTE, MINUTE)
        || 'empty' in raw || 'missing' in raw) return false
      const prices = normalizePrices(raw, this.series.tickSize)
      if (!prices) return false
      bars.push({ startMs: raw.startMs, ...this.#prices(prices) })
    }
    bars.sort((a, b) => a.startMs - b.startMs)
    const first = bars[0]!.startMs
    const end = bars.at(-1)!.startMs + MINUTE
    if (end - first > DAY || (this.#minuteEnd !== null && end < this.#minuteEnd)) return false
    const next = new Map(bars.map(bar => [bar.startMs, bar]))
    if (next.size !== bars.length) return false
    this.#minutes = next
    this.#minuteFirst = first
    this.#minuteEnd = end
    this.#minuteStale = history.stale
    this.#trimMinutes()
    this.#rebuildDisplay()
    return true
  }

  replace(snapshot: Snapshot): Update | null {
    const { baseMs } = this.series
    if (!validIdentity(snapshot, this.series)) return null
    const { fromMs, closedBeforeMs: end, slots } = snapshot
    const old = this.cursor
    if (!aligned(fromMs, baseMs) || !aligned(end, baseMs)
      || fromMs > end || end - fromMs > DAY || !Array.isArray(slots)
      || slots.length !== (end - fromMs) / baseMs
      || (old && (end < old.closedBeforeMs || (old.epoch === snapshot.epoch && snapshot.seq < old.seq)))
      || (this.#origin !== null && fromMs !== Math.max(this.#origin, end - DAY))) return null

    // A full, unique set of aligned slots in bounds proves there are no omissions.
    // Do not touch the accepted window, cursor or derived state during validation.
    const next = new Array<StoredSlot | undefined>(slots.length)
    let latest: number | null = null
    for (const raw of slots) {
      const slot = normalize(raw, this.series)
      if (!slot || raw.startMs < fromMs || raw.startMs >= end) return null
      const index = (raw.startMs - fromMs) / baseMs
      if (next[index] !== undefined) return null
      next[index] = slot
      if (typeof slot === 'object' && (latest === null || raw.startMs > latest)) latest = raw.startMs
    }
    const gaps: Gap[] = []
    for (let t = fromMs, index = 0; t < end; t += baseMs, index++) {
      if (next[index] === MISSING && (!old || t < this.firstMs! || t >= old.closedBeforeMs
        || this.#slots[this.#slotIndex(t)] !== MISSING)) {
        addGap(gaps, t, baseMs)
      }
    }
    this.#origin ??= fromMs
    this.firstMs = fromMs
    this.cursor = cursorOf(snapshot)
    this.#slots = next
    this.#slotOrigin = dayOffset(fromMs)
    this.#latest = latest
    for (const [duration, groups] of this.#groups) {
      groups.clear()
      for (let t = groupStart(fromMs, duration); t < end && fromMs < end; t += duration) {
        groups.set(t, this.#aggregate(t, duration))
      }
    }
    this.#trimMinutes()
    this.#rebuildDisplay()
    return { gaps }
  }

  push(event: Mutation): Update | 'duplicate' | null {
    const old = this.cursor
    if (!old || !validIdentity(event, this.series) || event.epoch !== old.epoch) return null
    // Retransmits can carry a now-regressing frontier. Ignore them first.
    if (event.seq <= old.seq) return 'duplicate'
    const { baseMs } = this.series
    const end = event.closedBeforeMs
    if (event.seq !== old.seq + 1 || !aligned(end, baseMs) || end < old.closedBeforeMs) return null
    const slot = normalize(event.slot, this.series)
    if (!slot || event.slot.startMs >= end) return null

    const oldFirst = this.firstMs!
    const oldEnd = old.closedBeforeMs
    const oldDisplayFirst = this.displayFirstMs!
    const oldDisplayEnd = this.displayFrontierMs!
    const first = Math.max(this.#origin!, end - DAY)
    const gaps: Gap[] = []
    if (this.#latest !== null && this.#latest < first) this.#latest = null
    const touchedMs = event.slot.startMs >= first ? event.slot.startMs : undefined
    // Newly closed slots overwrite expired ring positions. If none of the old
    // window survives, allocate and fill just the new retained window.
    if (first >= oldEnd) {
      this.#slots = new Array((end - first) / baseMs)
      this.#slotOrigin = dayOffset(first)
    }
    if (touchedMs !== undefined && touchedMs < oldEnd && slot === MISSING
      && this.#slots[this.#slotIndex(touchedMs)] !== MISSING) {
      addGap(gaps, touchedMs, baseMs)
    }
    for (let t = Math.max(first, oldEnd); t < end; t += baseMs) {
      if (t === touchedMs && slot !== MISSING) continue
      this.#slots[this.#slotIndex(t)] = MISSING
      addGap(gaps, t, baseMs)
    }
    if (touchedMs !== undefined) {
      this.#slots[this.#slotIndex(touchedMs)] = slot
      if (typeof slot === 'object') {
        if (this.#latest === null || touchedMs > this.#latest) this.#latest = touchedMs
      } else if (touchedMs === this.#latest) {
        this.#latest = null
        for (let t = touchedMs - baseMs; t >= first; t -= baseMs) {
          if (typeof this.#slots[this.#slotIndex(t)] === 'object') { this.#latest = t; break }
        }
      }
    }

    this.firstMs = first
    this.cursor = cursorOf(event)
    for (const [duration, groups] of this.#groups) {
      const dirty = new Set<number>()
      if (first > oldFirst) {
        const boundary = groupStart(first, duration)
        if (first >= oldEnd) groups.clear()
        else for (let t = groupStart(oldFirst, duration); t < boundary; t += duration) groups.delete(t)
        dirty.add(boundary)
      }
      if (touchedMs !== undefined) dirty.add(groupStart(touchedMs, duration))
      if (end > oldEnd) {
        for (let t = groupStart(Math.max(first, oldEnd), duration); t < end; t += duration) dirty.add(t)
      }
      for (const t of dirty) groups.set(t, this.#aggregate(t, duration))
    }
    if (this.#minutes.size) this.#updateDisplay(oldDisplayFirst, oldDisplayEnd, oldEnd, end, touchedMs)
    return { gaps, touchedMs }
  }

  #trimMinutes(): void {
    if (this.#minuteFirst === null) return
    const cutoff = this.displayFrontierMs! - DAY
    if (this.#minuteFirst >= cutoff) return
    this.#minuteFirst = null
    for (const start of this.#minutes.keys()) {
      if (start >= cutoff) { this.#minuteFirst = start; break }
      this.#minutes.delete(start)
    }
    if (this.#minuteFirst === null) this.#minuteEnd = null
  }

  #rebuildDisplay(): void {
    this.#displayGroups.clear()
    this.#latestMinute = null
    if (!this.#minutes.size) return
    const first = this.displayFirstMs!
    const end = this.displayFrontierMs!
    for (const duration of this.#groups.keys()) {
      const groups = new Map<number, Bucket>()
      this.#displayGroups.set(duration, groups)
      for (let t = groupStart(first, duration); t < end; t += duration) {
        groups.set(t, this.#aggregateDisplay(t, duration, first, end))
      }
    }
    this.#findLastHistoricalPrice()
  }

  #findLastHistoricalPrice(): void {
    this.#latestMinute = null
    if (this.#minuteEnd === null || this.#minuteFirst === null) return
    const minutes = this.#displayGroups.get(MINUTE)!
    for (let t = this.#minuteEnd - MINUTE; t >= this.#minuteFirst; t -= MINUTE) {
      if (minutes.get(t)?.history) { this.#latestMinute = t; return }
    }
  }

  #updateDisplay(oldFirst: number, oldEnd: number, oldLiveEnd: number, liveEnd: number, touchedMs?: number): void {
    this.#trimMinutes()
    if (!this.#minutes.size) { this.#displayGroups.clear(); this.#latestMinute = null; return }
    const first = this.displayFirstMs!
    const end = this.displayFrontierMs!
    for (const [duration, groups] of this.#displayGroups) {
      const dirty = new Set<number>()
      if (first > oldFirst) {
        const boundary = groupStart(first, duration)
        if (first >= oldEnd) groups.clear()
        else for (let t = groupStart(oldFirst, duration); t < boundary; t += duration) groups.delete(t)
        dirty.add(boundary)
      }
      if (touchedMs !== undefined && touchedMs >= first) dirty.add(groupStart(touchedMs, duration))
      if (liveEnd > oldLiveEnd) {
        for (let t = groupStart(Math.max(first, oldLiveEnd), duration); t < liveEnd; t += duration) dirty.add(t)
      }
      for (const t of dirty) {
        const bucket = this.#aggregateDisplay(t, duration, first, end)
        groups.set(t, bucket)
        if (duration === MINUTE && bucket.history && (this.#latestMinute === null || t > this.#latestMinute)) {
          this.#latestMinute = t
        }
      }
    }
    if (this.#latestMinute !== null && !this.bucket(this.#latestMinute, MINUTE)?.history) {
      this.#findLastHistoricalPrice()
    }
  }

  #aggregateDisplay(startMs: number, duration: number, first: number, frontier: number): Bucket {
    const end = startMs + duration
    const truncated = startMs < first
    // A subscription can start partway through the first priced minute.
    // Only a missing whole minute is a gap on a quote chart.
    let incomplete = truncated && (!this.#quoteStream || startMs + MINUTE <= first)
    let forming = end > frontier
    let sparse = false
    let hasHistory = false
    let hasLive = false
    let bar: Bar | null = null
    for (let t = groupStart(Math.max(startMs, first), MINUTE); t < Math.min(end, frontier); t += MINUTE) {
      let live = this.liveBucket(t, MINUTE)
      if (live && t < first && first > this.firstMs!) live = this.#aggregate(t, MINUTE, first)
      const historical = live?.state === 'complete' ? undefined : this.#minutes.get(t)
      // A sparse quote snapshot can contain only a few seconds of a closed
      // minute. Use the published OHLC as a unit and keep evidence separate.
      const published = this.#quoteStream && historical
      if (!published) {
        if (this.#quoteStream && live?.state === 'forming') forming = true
        else if (live?.state === 'sparse') sparse = true
        else if (live ? live.state !== 'complete' : !historical) incomplete = true
      }
      const observed = published ? null : live?.bar
      const prices = observed ?? historical
      if (!prices) continue
      if (observed) hasLive = true
      else hasHistory = true
      const volume = observed?.volume ?? 0
      if (!bar) {
        const { open, high, low, close } = prices
        bar = { open, high, low, close, volume }
      } else {
        bar.high = Math.max(bar.high, prices.high)
        bar.low = Math.min(bar.low, prices.low)
        bar.close = prices.close
        bar.volume += volume
      }
    }
    // Preserve the original live aggregation when no minute context contributes.
    const live = this.liveBucket(startMs, duration)
    if (!hasHistory && (startMs >= first || first <= this.firstMs!)) {
      bar = live?.bar ?? null
    }
    if (!hasHistory && live?.state === 'forming') forming = true
    const result: Bucket = {
      startMs, bar, truncated,
      state: forming ? 'forming' : incomplete ? 'incomplete' : sparse ? 'sparse' : 'complete',
    }
    if (hasHistory) {
      result.history = hasLive ? 'mixed' : 'only'
      result.stale = this.#minuteStale
    }
    return result
  }

  #partialState(startMs: number, duration: number, prices: Bar | null): Bucket['state'] {
    if (!this.#quoteStream || !prices || MINUTE % this.series.baseMs !== 0) return 'incomplete'
    // The 1m cache is built before its parents. A verified empty minute
    // has coverage, but an absent or wholly unobserved minute does not.
    if (duration > MINUTE) {
      for (let t = startMs; t < startMs + duration; t += MINUTE) {
        const minute = this.liveBucket(t, MINUTE)
        if (!minute || minute.state === 'incomplete') return 'incomplete'
      }
    }
    return 'sparse'
  }

  #aggregate(startMs: number, duration: number, first = this.firstMs!): Bucket {
    const end = startMs + duration
    const frontier = this.cursor!.closedBeforeMs
    const truncated = startMs < first
    let incomplete = truncated
    let prices: Bar | null = null
    const { baseMs } = this.series
    const capacity = DAY / baseMs
    const from = Math.max(startMs, first)
    const to = Math.min(end, frontier)
    for (let t = from, index = this.#slotIndex(from); t < to; t += baseMs, index = (index + 1) % capacity) {
      const slot = this.#slots[index]!
      if (slot === MISSING) { incomplete = true; continue }
      if (slot === EMPTY) continue
      if (!prices) {
        const { open, high, low, close, volume } = slot
        prices = { open, high, low, close, volume }
      } else {
        prices.high = Math.max(prices.high, slot.high)
        prices.low = Math.min(prices.low, slot.low)
        prices.close = slot.close
        prices.volume += slot.volume
      }
    }
    return {
      startMs, bar: prices && this.#bar(prices), truncated,
      state: end > frontier ? 'forming' : incomplete ? this.#partialState(startMs, duration, prices) : 'complete',
    }
  }
}
