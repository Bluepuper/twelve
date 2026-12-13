import { MinutePages, type StoredMinute, type Window } from './pages.js'
import { groupStart } from './scales.js'
import type { Bar, Bucket, Cursor, MinuteHistory, MinutePage, Mutation, PageResult, Series, Slot, Snapshot } from './types.js'

export const DAY = 86_400_000
const MINUTE = 60_000
/** Supported UTC candle lengths in milliseconds. Each divides a day. */
export const DURATIONS: readonly number[] = Object.freeze([
  1_000, 5_000, 10_000, 15_000, 30_000,
  MINUTE, 3 * MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE,
  60 * MINUTE, 120 * MINUTE, 240 * MINUTE,
])
type Gap = [number, number]
type Prices = Omit<Bar, 'volume'>
const EMPTY = Symbol('empty')
const MISSING = Symbol('missing')
type StoredSlot = (Bar & { partialStart?: true }) | typeof EMPTY | typeof MISSING
export type Update = { gaps: Gap[], touchedMs?: number, expiredFromMs?: number }
export type TickLimits = { highTicks: number, lowTicks: number }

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
    if ('open' in slot || 'high' in slot || 'low' in slot || 'close' in slot || 'volume' in slot || 'partialStart' in slot) return null
    if ('empty' in slot) return slot.empty === true && !('missing' in slot) ? EMPTY : null
    return slot.missing === true ? MISSING : null
  }
  const volume = slot.volume
  const prices = normalizePrices(slot, series.tickSize)
  if (!prices || !Number.isFinite(volume) || volume < 0 || (slot.partialStart !== undefined && slot.partialStart !== true)) return null
  return slot.partialStart ? { ...prices, volume, partialStart: true } : { ...prices, volume }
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
  readonly #minutes = new Map<number, StoredMinute>()
  readonly pages = new MinutePages()
  readonly #paged: boolean
  #minuteFirst: number | null = null
  #minuteEnd: number | null = null
  #latestMinute: number | null = null
  #origin: number | null = null
  #latest: number | null = null
  cursor: Cursor | null = null
  firstMs: number | null = null

  constructor(series: Series, quoteStream = false, paged = false) {
    this.series = { ...series }
    this.#decimals = decimalPlaces(series.tickSize)
    this.#quoteStream = quoteStream
    this.#paged = paged
    for (const duration of DURATIONS) {
      if (duration >= MINUTE && duration % series.baseMs === 0) this.#groups.set(duration, new Map())
    }
  }

  get displayFrontierMs(): number | null {
    const live = this.cursor?.closedBeforeMs ?? null
    if (live === null || this.#minuteEnd === null) return live ?? this.#minuteEnd
    return Math.max(live, this.#minuteEnd)
  }

  get displayFirstMs(): number | null {
    const first = this.recentFirstMs
    return first === null ? null : this.pages.first(first)
  }

  get recentFirstMs(): number | null {
    if (this.#minuteFirst === null) return this.firstMs
    if (this.firstMs === null) return this.#minuteFirst
    const first = Math.min(this.firstMs, this.#minuteFirst)
    return Math.max(first, this.retentionStartMs)
  }

  get retentionStartMs(): number {
    // Keep a complete recent response while quotes advance. The response
    // itself remains capped at 1,440 rows, independent of older pages.
    return this.displayFrontierMs! - (this.#paged ? 2 * DAY : DAY)
  }

  get liveOriginMs(): number | null { return this.#origin }
  get liveLastPriceMs(): number | null { return this.#latest }

  get liveLastPrice(): number | null {
    if (this.#latest === null) return null
    const slot = this.#slots[this.#slotIndex(this.#latest)]
    return typeof slot === 'object' ? this.#price(slot.close) : null
  }

  windowAt(timeMs: number): Window {
    return this.pages.window(timeMs, { first: this.recentFirstMs!, end: this.displayFrontierMs! })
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
    return this.liveLastPrice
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

  #stored(startMs: number): StoredSlot | undefined {
    if (!this.cursor || startMs < this.firstMs! || startMs >= this.cursor.closedBeforeMs
      || !aligned(startMs, this.series.baseMs)) return undefined
    return this.#slots[this.#slotIndex(startMs)]
  }

  /** Skip empty slots and bars strictly inside both tick limits. A null
   * result guarantees no touch. Missing coverage must remain distinct. */
  readCandidate(startMs: number, limits: TickLimits | null): Bar | 'gap' | null {
    const slot = this.#stored(startMs)
    if (!slot || slot === MISSING) return 'gap'
    if (slot === EMPTY || (limits && slot.high < limits.highTicks && slot.low > limits.lowTicks)) return null
    return this.#bar(slot)
  }

  read(startMs: number): Slot | null {
    const slot = this.#stored(startMs)
    if (slot === MISSING) return { startMs, missing: true }
    if (slot === EMPTY) return { startMs, empty: true }
    if (!slot) return null
    const bar: Slot = { startMs, ...this.#bar(slot) }
    if (slot.partialStart) bar.partialStart = true
    return bar
  }

  bucket(startMs: number, duration: number): Bucket | null {
    if (duration < MINUTE) return this.liveBucket(startMs, duration)
    if (this.pages.size && startMs < this.recentFirstMs! && this.#groups.has(duration) && aligned(startMs, duration)) {
      const page = this.pages.at(startMs)
      const end = startMs + duration
      if (page && end <= page.end && end <= this.recentFirstMs!) {
        // Only fully contained buckets are immutable. Re-evaluate a seam
        // against its two neighbors on demand, including after eviction.
        let groups = page.groups.get(duration)
        if (!groups) page.groups.set(duration, groups = new Map())
        let bucket = groups.get(startMs)
        if (!bucket) {
          bucket = this.#aggregateDisplay(startMs, duration, page.first, page.end)
          groups.set(startMs, bucket)
        }
        return bucket
      }
      if (page || this.pages.at(end - 1)) {
        return this.#aggregateDisplay(startMs, duration, this.windowAt(startMs).first, this.displayFrontierMs!)
      }
    }
    if (this.#minutes.size) return this.#displayGroups.get(duration)?.get(startMs) ?? null
    return this.liveBucket(startMs, duration)
  }

  liveBucket(startMs: number, duration: number): Bucket | null {
    // Seconds have no historical substitute. Read the retained ring directly
    // (at most 30 slots) instead of caching another day at each resolution.
    if (duration < MINUTE) {
      if (!this.cursor || !DURATIONS.includes(duration) || duration % this.series.baseMs
        || !aligned(startMs, duration) || this.firstMs! === this.cursor.closedBeforeMs
        || startMs + duration <= this.firstMs! || startMs >= this.cursor.closedBeforeMs) return null
      return this.#aggregate(startMs, duration)
    }
    return this.#groups.get(duration)?.get(startMs) ?? null
  }

  #readMinutes(page: MinutePage, stale: boolean): StoredMinute[] | null {
    if (!page || page.symbol !== this.series.symbol || MINUTE % this.series.baseMs !== 0
      || typeof stale !== 'boolean' || !Array.isArray(page.bars)
      || !page.bars.length || page.bars.length > DAY / MINUTE) return null
    const bars: StoredMinute[] = []
    for (const raw of page.bars) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)
        || !aligned(raw.startMs, MINUTE) || !aligned(raw.startMs + MINUTE, MINUTE)
        || 'empty' in raw || 'missing' in raw) return null
      const prices = normalizePrices(raw, this.series.tickSize)
      if (!prices) return null
      bars.push({ startMs: raw.startMs, ...this.#prices(prices), stale })
    }
    bars.sort((a, b) => a.startMs - b.startMs)
    if (bars.at(-1)!.startMs + MINUTE - bars[0]!.startMs > DAY) return null
    for (let i = 1; i < bars.length; i++) if (bars[i]!.startMs === bars[i - 1]!.startMs) return null
    return bars
  }

  setMinutes(history: MinuteHistory): boolean {
    const bars = this.#readMinutes(history, history?.stale)
    if (!bars) return false
    const first = bars[0]!.startMs
    const end = bars.at(-1)!.startMs + MINUTE
    if (this.#minuteEnd !== null && end < this.#minuteEnd) return false
    if (this.#paged) this.pages.anchor(first)
    // Hold the rolling prefix only until it fills one grid day. Hand that
    // day to the ordinary page cache instead of leaving a one-minute seam.
    const keepFrom = this.#paged ? this.pages.boundary(first + MINUTE) - DAY : first
    const preserve = this.#paged && this.#minuteFirst !== null && this.#minuteFirst <= keepFrom && this.#minuteEnd! >= first
    if (preserve && this.#minuteFirst! < keepFrom) this.#archiveDay(keepFrom)
    for (const t of this.#minutes.keys()) if (!preserve || t < keepFrom || t >= first) this.#minutes.delete(t)
    for (const bar of bars) this.#minutes.set(bar.startMs, bar)
    this.#minuteFirst = preserve ? keepFrom : first
    this.#minuteEnd = end
    this.#trimMinutes()
    this.#rebuildDisplay()
    return true
  }

  setMinutePage(beforeMs: number, page: MinutePage): PageResult {
    const recent = this.recentFirstMs
    if (recent === null || !aligned(beforeMs, MINUTE) || !aligned(beforeMs - DAY, MINUTE)
      || beforeMs > this.pages.boundary(recent) || beforeMs !== this.pages.boundary(beforeMs)
      || this.pages.at(beforeMs - 1)) return 'rejected'
    // A page can extend the current region in either direction. Reject
    // unrelated or late responses rather than creating a detached region.
    if (beforeMs !== this.pages.boundary(recent) && !this.pages.at(beforeMs)
      && !this.pages.at(beforeMs - DAY - 1)) return 'rejected'
    if (page?.symbol === this.series.symbol && Array.isArray(page.bars) && !page.bars.length) return 'end'
    const bars = this.#readMinutes(page, false)
    if (!bars || bars[0]!.startMs < beforeMs - DAY || bars.at(-1)!.startMs >= beforeMs) return 'rejected'
    this.pages.add(beforeMs, bars)
    return 'loaded'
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
    const oldDisplayFirst = this.recentFirstMs!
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
    if (this.#minutes.size) this.#updateDisplay(oldDisplayFirst, oldDisplayEnd, oldFirst, oldEnd, end, touchedMs)
    return { gaps, touchedMs, expiredFromMs: first > oldFirst ? oldFirst : undefined }
  }

  #archiveDay(end: number): void {
    if (this.#minuteFirst! > end - DAY || this.#minuteEnd! < end) return
    const rows = [...this.#minutes.values()].filter(bar => bar.startMs >= end - DAY && bar.startMs < end)
    this.pages.add(end, rows)
  }

  #trimMinutes(): void {
    if (this.#minuteFirst === null) return
    let cutoff = this.retentionStartMs
    if (this.#minuteFirst >= cutoff) return
    // A live second can cross the grid boundary ahead of the next refresh.
    // Transfer the outgoing day before trimming any of its prices.
    if (this.#paged) {
      const end = this.pages.boundary(this.#minuteFirst + MINUTE)
      this.#archiveDay(end)
      cutoff = Math.max(cutoff, end)
    }
    if (this.#minuteEnd! - MINUTE < cutoff) {
      this.#minutes.clear()
      this.#minuteFirst = this.#minuteEnd = null
      return
    }
    while (this.#minuteFirst < cutoff || !this.#minutes.has(this.#minuteFirst)) {
      this.#minutes.delete(this.#minuteFirst)
      this.#minuteFirst += MINUTE
    }
  }

  #rebuildDisplay(): void {
    this.#displayGroups.clear()
    this.#latestMinute = null
    if (!this.#minutes.size) return
    const first = this.recentFirstMs!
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

  #updateDisplay(oldFirst: number, oldEnd: number, oldLiveFirst: number, oldLiveEnd: number,
    liveEnd: number, touchedMs?: number): void {
    this.#trimMinutes()
    if (!this.#minutes.size) { this.#displayGroups.clear(); this.#latestMinute = null; return }
    const first = this.recentFirstMs!
    const end = this.displayFrontierMs!
    for (const [duration, groups] of this.#displayGroups) {
      const dirty = new Set<number>()
      if (first > oldFirst) {
        const boundary = groupStart(first, duration)
        if (first >= oldEnd) groups.clear()
        else for (let t = groupStart(oldFirst, duration); t < boundary; t += duration) groups.delete(t)
        dirty.add(boundary)
      }
      // The live ring can expire underneath retained minute history. Remove
      // old quote counts and fall back to the published minute, or a real gap.
      if (this.firstMs! > oldLiveFirst) {
        for (let t = groupStart(Math.max(first, oldLiveFirst), duration); t < this.firstMs! && t < oldLiveEnd; t += duration) {
          dirty.add(t)
        }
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

  #aggregateDisplay(startMs: number, duration: number, first: number, frontier: number, liveOnly = false): Bucket {
    const end = startMs + duration
    const truncated = startMs < first
    // A subscription can start partway through the first priced minute.
    // Only a missing whole minute is a gap on a quote chart.
    let incomplete = truncated && (!this.#quoteStream || startMs + MINUTE <= first)
    let forming = end > frontier
    let sparse = false
    let hasHistory = false
    let stale = false
    let hasLive = false
    let partialStart = false
    let bar: Bar | null = null
    for (let t = groupStart(Math.max(startMs, first), MINUTE); t < Math.min(end, frontier); t += MINUTE) {
      let live = this.liveBucket(t, MINUTE)
      if (live && t < first && first > this.firstMs!) live = this.#aggregate(t, MINUTE, first)
      const historical = liveOnly || live?.state === 'complete' ? undefined : t < this.recentFirstMs!
        ? this.pages.at(t)?.minutes.get(t) : this.#minutes.get(t)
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
      else {
        hasHistory = true
        stale ||= historical!.stale
      }
      const volume = observed?.volume ?? 0
      if (!bar) {
        partialStart = !!observed && !!live?.partialStart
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
    if (!liveOnly && !hasHistory) {
      const live = this.liveBucket(startMs, duration)
      if (startMs >= first || first <= this.firstMs!) bar = live?.bar ?? null
      if (live?.state === 'forming') forming = true
    }
    const result: Bucket = {
      startMs, bar, truncated,
      state: forming ? 'forming' : incomplete ? 'incomplete' : sparse ? 'sparse' : 'complete',
    }
    if (partialStart) result.partialStart = true
    if (hasHistory) {
      result.history = hasLive ? 'mixed' : 'only'
      result.stale = stale
    }
    return result
  }

  #aggregate(startMs: number, duration: number, first = this.firstMs!): Bucket {
    const end = startMs + duration
    const frontier = this.cursor!.closedBeforeMs
    // DURATIONS is ascending. Affected live minutes are already current,
    // so even a four-hour candle never needs to rescan 14,400 seconds.
    if (duration > MINUTE && this.#groups.has(MINUTE)) {
      return this.#aggregateDisplay(startMs, duration, first, frontier, true)
    }
    const truncated = startMs < first
    let incomplete = truncated
    let missingOpen = false
    let partialStart = false
    let prices: Bar | null = null
    const { baseMs } = this.series
    const capacity = DAY / baseMs
    const from = Math.max(startMs, first)
    const to = Math.min(end, frontier)
    for (let t = from, index = this.#slotIndex(from); t < to; t += baseMs, index = (index + 1) % capacity) {
      const slot = this.#slots[index]!
      if (slot === MISSING) { incomplete = true; continue }
      if (slot === EMPTY) continue
      // An earlier backfill can improve the first observed price without
      // reaching the opening boundary. Keep the warning through that case.
      if (slot.partialStart && (!prices || missingOpen)) partialStart = true
      if (!prices) {
        missingOpen = incomplete
        const { open, high, low, close, volume } = slot
        prices = { open, high, low, close, volume }
      } else {
        prices.high = Math.max(prices.high, slot.high)
        prices.low = Math.min(prices.low, slot.low)
        prices.close = slot.close
        prices.volume += slot.volume
      }
    }
    const sparse = this.#quoteStream && prices && MINUTE % baseMs === 0
    const result: Bucket = {
      startMs, bar: prices && this.#bar(prices), truncated,
      state: end > frontier ? 'forming' : !incomplete ? 'complete' : sparse ? 'sparse' : 'incomplete',
    }
    if (duration >= MINUTE && partialStart && result.state !== 'complete') result.partialStart = true
    return result
  }
}
