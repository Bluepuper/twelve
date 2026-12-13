import { breakout } from './breakout.js'
import { capture, captureSnapshot, Changes, observationChange } from './changes.js'
import { Data, DAY, DURATIONS, priceFromTicks, ticks, validSeries, type Update } from './data.js'
import { entryTiming } from './entry-timing.js'
import { copyInspection, readEvidence, reevaluate, refresh, validateLevels } from './inspections.js'
import { magnify, recordedSeconds, supportsMagnifier } from './magnifier.js'
import { boundary, copyRange, endpoint, measure, MINUTE, readCandle } from './measure.js'
import { QuotePreview } from './quote-preview.js'
import { clampView, groupStart, zoomView } from './scales.js'
import type {
  BreakoutDirection, BreakoutSummary, Bucket, CandleSummary, ChartOptions, Detail, EntryTimingSummary, Inspection,
  MagnifiedCandle, MagnifiedSecond, QuoteInput, Range, RangeReason, RangeSummary, Series, Status, Viewport,
} from './types.js'

function validateTimeframe(ms: number, series: Series | null): void {
  if (!DURATIONS.includes(ms) || (series && ms % series.baseMs !== 0)) {
    throw new RangeError('Choose a supported timeframe divisible by the series resolution.')
  }
}

// A host can retain any individual callback indefinitely. Invalidating a
// connection must also sever that callback's reference to the chart owner.
function connection(delegate: QuoteInput | null) {
  const input: QuoteInput = {
    setHistory: snapshot => delegate?.setHistory(snapshot) ?? false,
    setMinutes: history => delegate?.setMinutes(history) ?? false,
    previewQuote: quote => delegate?.previewQuote(quote) ?? false,
    setMinutePage: (beforeMs, page) => delegate?.setMinutePage(beforeMs, page) ?? 'rejected',
    push: event => delegate?.push(event),
    disconnected: () => delegate?.disconnected(),
  }
  return { input, revoke: () => { delegate = null } }
}

/** The host owns connections. Only the latest live handle can commit to this state. */
export class ChartState {
  #options: ChartOptions
  #changed: (area?: 'entry') => void
  #revoke?: () => void
  #data: Data | null = null
  #preview?: QuotePreview
  #status: Status = { state: 'loading' }
  #timeframeMs: number
  #view: Viewport
  #initialCount = 48
  #initialFit = true
  #secondsZoomMs: number | null = null
  #detail: Detail | null = null
  #selectedMs: number | null = null
  #candleCache: CandleSummary | null | undefined
  #changes = new Changes()
  #range: RangeSummary | null = null
  #rangeRevision = 0
  #rangeDraftMs: number | null = null
  #breakout: BreakoutSummary | null = null
  #breakoutSelectionMs: number | null = null
  #entryTiming: EntryTimingSummary | null = null
  #earliestMs = Infinity
  #coveredFromMs = 0
  #generation = 0
  #destroyed = false

  constructor(options: ChartOptions, changed: (area?: 'entry') => void = () => {}) {
    validateTimeframe(options.timeframeMs, null)
    this.#options = options
    this.#changed = changed
    this.#timeframeMs = options.timeframeMs
    this.#view = this.#initialView()
  }

  get series(): Series | null { return this.#data?.series ?? null }
  get status(): Status { return this.#status }
  // Following a pending price is a projection. Keep the accepted position
  // intact so discarding a rejected connection cannot move the stale view.
  get viewport(): Viewport {
    return this.previewing && this.#view.following ? this.#clamp(this.#view, undefined, true) : this.#view
  }
  get timeframeMs(): number { return this.#timeframeMs }
  get detail(): Detail | null { return this.#detail }
  get frontierMs(): number | null { return this.#data?.cursor?.closedBeforeMs ?? null }
  // Measurements always use the reconciled minute window, even while the
  // chart is showing only retained observations or waiting for its first one.
  get minuteFrontierMs(): number | null { return this.#data?.displayFrontierMs ?? null }
  get minuteFirstMs(): number | null { return this.#data?.displayFirstMs ?? null }
  get #acceptedEndMs(): number | null {
    if (this.#timeframeMs >= MINUTE) return this.minuteFrontierMs
    return this.liveFirstMs === this.frontierMs ? null : this.frontierMs
  }
  get receiptTime(): boolean { return this.#timeframeMs < MINUTE && !!this.#preview?.receiptTime }
  get displayFrontierMs(): number | null { return this.#displayEnd(true) }
  #displayEnd(exclusive: boolean): number | null {
    const last = this.#preview?.last(this.#timeframeMs)
    if (last == null) return this.#acceptedEndMs
    // Keyboard navigation needs an exclusive end. Follow the instant itself
    // so a receipt at xx:59.999 never scrolls into the next minute early.
    const end = exclusive ? last + 1 : last
    return this.receiptTime ? end : Math.max(this.#acceptedEndMs ?? -Infinity, end)
  }
  get firstMs(): number | null {
    const accepted = this.#timeframeMs >= MINUTE ? this.minuteFirstMs
      : this.receiptTime || this.liveFirstMs === this.frontierMs ? null : this.liveFirstMs
    return accepted ?? this.#preview?.first(this.#timeframeMs) ?? null
  }
  get liveFirstMs(): number | null { return this.#data?.firstMs ?? null }
  get previewing(): boolean { return this.#preview?.last(this.#timeframeMs) != null }
  get lastPrice(): number | null {
    if (this.previewing) return this.#preview!.price
    return (this.#timeframeMs < MINUTE ? this.#data?.liveLastPrice : this.#data?.lastPrice) ?? null
  }
  get lastPriceMs(): number | null {
    return this.#preview?.last(this.#timeframeMs)
      ?? (this.#timeframeMs < MINUTE ? this.#data?.liveLastPriceMs : this.#data?.lastPriceMs) ?? null
  }
  get range(): RangeSummary | null { return this.#range }
  // An interior correction can leave every field of the summary unchanged.
  get rangeRevision(): number { return this.#rangeRevision }
  get rangeDraftMs(): number | null { return this.#rangeDraftMs }
  get breakout(): BreakoutSummary | null { return this.#breakout }
  get breakoutSelectionMs(): number | null { return this.#breakoutSelectionMs }
  get entryTiming(): EntryTimingSummary | null { return this.#entryTiming }
  get candle(): CandleSummary | null {
    if (this.#candleCache === undefined) {
      const detail = this.#detail
      this.#candleCache = detail ? this.#readCandle(detail.startMs, detail.endMs - detail.startMs)
        : this.#selectedMs === null ? null : this.candleAt(this.#selectedMs)
    }
    return this.#candleCache
  }
  get canPin(): boolean {
    const detail = this.#detail
    const first = this.firstMs
    if (!detail || detail.seen || !detail.now.bar || first === null || this.receiptTime) return false
    const bucket = this.#data?.bucket(detail.startMs, detail.endMs - detail.startMs)
    return !!bucket?.bar && !bucket.history && first <= this.#coveredFromMs
  }

  #clearPreview(): void {
    if (!this.#preview) return
    this.#preview.disconnect()
    if (!this.#preview.receiptTime) this.#preview = undefined
    this.#candleCache = undefined
  }

  setSeries(series: Series): QuoteInput {
    if (this.#destroyed) throw new Error('Chart destroyed.')
    if (!validSeries(series, this.#timeframeMs)) throw new RangeError('Invalid symbol, base interval or tick size.')
    this.#revoke?.()
    this.#clearPreview()
    const previous = this.series
    const same = previous && previous.symbol === series.symbol
      && previous.tickSize === series.tickSize && previous.baseMs === series.baseMs
    const recovering = !!same && (this.frontierMs !== null || !!this.#preview?.receiptTime)
    const removed = !same && !!this.#detail?.seen
    const rangeRemoved = !same && this.#range !== null
    if (!same) {
      this.#preview = undefined
      this.#data = new Data(series, this.#options.quoteStream === true, !!this.#options.onHistoryEdge)
      this.#changes = new Changes()
      this.#selectedMs = this.#rangeDraftMs = null
      this.#candleCache = undefined
      this.#resetRange()
      this.#earliestMs = Infinity
      this.#detail = null
      this.#secondsZoomMs = null
      this.#view = this.#initialView()
      this.#initialFit = true
    }
    const generation = ++this.#generation
    const current = () => generation === this.#generation && !this.#destroyed
    let active = true
    let ready = false
    const valid = () => active && current()
    const stale = () => {
      if (!valid()) return
      active = false
      this.#revoke?.()
      this.#clearPreview()
      this.#status = { state: 'stale' }
      this.#changed()
      if (current()) this.#options.onStatus?.({ state: 'stale' })
      if (current()) this.#options.onResync?.()
    }
    const publish = (update: Update, history: boolean, prior: ReturnType<typeof capture>, oldEnd: number | null) => {
      this.#preview?.closeBefore(this.frontierMs!)
      this.#status = { state: 'live' }
      this.#earliestMs = Math.min(this.#earliestMs, this.minuteFirstMs!)
      this.#changes.commit(this.#data!, prior, history && oldEnd !== null ? 'recovery' : 'stream')
      const expired = this.#onCommit(update, history, oldEnd !== this.frontierMs)
      const reason = this.#refreshRange(prior.first, history ? undefined : update, oldEnd)
      this.#changed()
      if (reason && valid()) this.#notifyRange(reason)
      if (expired && valid()) this.#options.onPinCleared?.('expired')
      if (history && valid()) this.#options.onStatus?.({ state: 'live' })
      for (const newGap of update.gaps) {
        if (!valid()) break
        this.#options.onStatus?.({ state: 'live', newGap })
      }
    }
    const { input, revoke } = connection({
      setHistory: snapshot => {
        if (!valid()) return false
        const oldEnd = this.frontierMs
        const prior = ready ? null : captureSnapshot(this.#data!, snapshot)
        if (!prior) { stale(); return false }
        const update = this.#data!.replace(snapshot)
        if (!update) { stale(); return false }
        ready = true
        publish(update, true, prior, oldEnd)
        return true
      },
      previewQuote: quote => {
        if (!valid() || !this.#options.quoteStream) return false
        const receipts = this.receiptTime
        const preview = this.#preview ?? new QuotePreview(this.#data!)
        if (!preview.push(quote, recovering && !ready)) return false
        this.#preview = preview
        if (receipts !== this.receiptTime && !this.#detail?.seen) {
          this.#selectedMs = null
          this.#detail = null
        }
        this.#candleCache = undefined
        this.#changed()
        return true
      },
      setMinutes: history => {
        if (!valid()) return false
        const prior = capture(this.#data!)
        if (!this.#data!.setMinutes(history)) return false
        this.#prunePages()
        this.#earliestMs = Math.min(this.#earliestMs, this.minuteFirstMs!)
        this.#changes.commit(this.#data!, prior, 'history')
        this.#candleCache = undefined
        const reason = this.#refreshRange(prior.first)
        if (this.#timeframeMs >= MINUTE) {
          this.#view = this.#clamp(this.#initialFit ? this.#initialView() : this.#view)
          this.#initialFit = false
        }
        this.#changed()
        if (reason && valid()) this.#notifyRange(reason)
        return true
      },
      setMinutePage: (beforeMs, page) => {
        if (!valid()) return 'rejected'
        const first = this.minuteFirstMs
        const result = this.#data!.setMinutePage(beforeMs, page)
        if (result !== 'loaded') return result
        // Pages establish a baseline. Keep the live cursor, viewport and
        // evidence untouched, including when the user reverses direction.
        this.#prunePages()
        this.#earliestMs = Math.min(this.#earliestMs, this.minuteFirstMs!)
        this.#candleCache = undefined
        const reason = this.#range && this.#contextStart() < beforeMs && this.#range.endMs > beforeMs - DAY
          ? this.#refreshRange(first) : null
        this.#changed()
        if (reason && valid()) this.#notifyRange(reason)
        return result
      },
      push: event => {
        if (!valid()) return
        const oldEnd = this.frontierMs
        const prior = capture(this.#data!, event?.slot?.startMs ?? NaN)
        const update = ready ? this.#data!.push(event) : null
        if (!update) { stale(); return }
        if (update !== 'duplicate') publish(update, false, prior, oldEnd)
      },
      disconnected: stale,
    })
    this.#revoke = revoke
    this.#status = { state: this.minuteFrontierMs === null ? 'loading' : 'stale' }
    this.#changed()
    if (rangeRemoved && valid()) this.#notifyRange('series')
    if (removed && valid()) this.#options.onPinCleared?.('series')
    if (valid()) this.#options.onStatus?.({ ...this.#status })
    return input
  }

  #onCommit(update: Update, history: boolean, advanced: boolean): boolean {
    this.#prunePages()
    this.#candleCache = undefined
    if (this.#selectedMs !== null && this.#selectedMs + this.#timeframeMs <= this.firstMs!) this.#selectedMs = null
    // A correction may remove the latest price without moving the frontier.
    // It must not scroll the viewport back to a much earlier quote.
    if (this.#timeframeMs >= MINUTE || advanced) this.#view = this.#clamp(this.#view)
    const detail = this.#detail
    if (!detail) return false
    if (this.liveFirstMs! > this.#coveredFromMs) {
      this.#detail = null
      this.#selectedMs = null
      this.#changes.release()
      return !!detail.seen
    }
    const t = update.touchedMs
    let affected = history || (t !== undefined && t >= detail.startMs && t < detail.endMs)
    if (!affected && detail.endMs - detail.startMs < MINUTE) {
      // All sub-minute candles fit in one UTC minute. A backfill or expiry
      // outside the pin can change proof of its opening without editing it.
      const minute = groupStart(detail.startMs, MINUTE)
      const resolved = !this.#data!.liveBucket(minute, MINUTE)?.partialStart
      affected = detail.now.slots.some(slot => 'open' in slot && slot.partialStart
        && resolved !== !!detail.now.resolvedStarts?.has(slot.startMs))
    }
    if (affected) {
      const updated = refresh(this.#data!, detail)
      if (detail.seen) {
        updated.observationChange = observationChange(detail.now, updated.now, this.series!.baseMs,
          history ? 'recovery' : 'stream') ?? detail.observationChange
      }
      this.#detail = updated
    }
    return false
  }

  #notifyRange(reason: RangeReason): void {
    this.#options.onRangeChange?.(this.getRange(), reason)
  }

  // The preceding close can change the first approach without changing
  // any measurement inside the interval. Protect its page and track edits.
  #contextStart(): number {
    return this.#range!.startMs - (this.#breakout ? MINUTE : 0)
  }

  #resetRange(): void {
    this.#range = null
    this.#replaceBreakout(null)
    this.#entryTiming = null
  }

  #refreshRange(oldFirst: number | null, update?: Update, oldEnd?: number | null): RangeReason | null {
    if (!this.#range) return null
    const { startMs, endMs } = this.#range
    const first = this.minuteFirstMs!
    if (endMs <= first) {
      this.#resetRange()
      return 'expired'
    }
    if (update) {
      const from = this.#contextStart()
      const t = update.touchedMs
      const touched = t !== undefined && from <= t && t < endMs
      const advanced = oldEnd !== this.frontierMs && oldEnd! < endMs && this.frontierMs! > from
      const trimmed = oldFirst !== first && first > from
      const expired = update.expiredFromMs !== undefined && update.expiredFromMs < endMs && this.liveFirstMs! > from
      if (!touched && !advanced && !trimmed && !expired) return null
    }
    const next = measure(this.#data!, startMs, endMs, !!this.#options.quoteStream, this.#earliestMs)
    // The measured fields can stay identical even when the order of hits reverses.
    this.#refreshAnalyses(next)
    if (JSON.stringify(next) === JSON.stringify(this.#range)) return null
    this.#range = next
    return 'update'
  }

  setRange(a: number, b: number): void {
    boundary(a, this.#data)
    boundary(b, this.#data)
    const startMs = Math.min(a, b)
    const endMs = Math.max(a, b)
    if (startMs === endMs || endMs - startMs > DAY) throw new RangeError('Choose distinct boundaries up to one day apart.')
    const window = this.minuteFirstMs === null ? null : this.#data!.windowAt((startMs + endMs) / 2)
    if (!window || endMs <= window.first || startMs >= window.end) {
      throw new RangeError('Choose a range overlapping displayed history.')
    }
    this.#range = measure(this.#data!, startMs, endMs, !!this.#options.quoteStream, this.#earliestMs)
    this.#rangeDraftMs = null
    this.#refreshAnalyses(this.#range)
    this.#prunePages()
    this.#changed()
    this.#notifyRange('set')
  }

  getRange(): RangeSummary | null { return this.#range && copyRange(this.#range) }

  clearRange(): void {
    const active = this.#range !== null
    if (!active && this.#rangeDraftMs === null) return
    this.#rangeDraftMs = null
    this.#resetRange()
    this.#prunePages()
    this.#changed()
    if (active) this.#notifyRange('clear')
  }

  setRangeDraft(ms: number | null): void {
    if (ms !== null) boundary(ms, this.#data)
    if (ms === this.#rangeDraftMs) return
    this.#rangeDraftMs = ms
    this.#prunePages()
    this.#changed()
  }

  defaultBreakoutLevel(): number | null {
    const { low, high } = this.#range ?? {}
    if (!low || !high) return null
    const tick = this.series!.tickSize
    return priceFromTicks(Math.round((ticks(low.price, tick)! + ticks(high.price, tick)!) / 2), tick)
  }

  #replaceBreakout(next: BreakoutSummary | null): void {
    this.#breakout = next
    if (!next?.attempts.some(attempt => attempt.startMs === this.#breakoutSelectionMs)) {
      this.#breakoutSelectionMs = next?.attempts[0]?.startMs ?? null
    }
  }

  #refreshAnalyses(range: RangeSummary): void {
    this.#rangeRevision++
    if (this.#breakout) {
      const { level, direction } = this.#breakout
      this.#replaceBreakout(breakout(this.#data!, range, level, direction))
    }
    if (this.#entryTiming) {
      const { upper, lower } = this.#entryTiming
      this.#entryTiming = entryTiming(this.#data!, range, upper, lower)
    }
  }

  setBreakout(level: number, direction: BreakoutDirection = 'up'): void {
    if (!this.#range) throw new RangeError('Choose a range before testing a breakout.')
    if (level === this.#breakout?.level && direction === this.#breakout?.direction) return
    this.#replaceBreakout(breakout(this.#data!, this.#range, level, direction))
    this.#changed()
  }

  dragBreakout(price: number, { min, max }: Range): void {
    if (!this.#breakout) return
    const tick = this.series!.tickSize
    let units = Math.round(Math.max(min, Math.min(max, price)) / tick)
    // Padding is fractional. Round inward at an edge so the line stays
    // grabbable even when the nearest tick falls just outside the plot.
    const nearest = priceFromTicks(units, tick)
    if (nearest < min) units++
    if (nearest > max) units--
    if (Number.isSafeInteger(units)) this.setBreakout(priceFromTicks(units, tick), this.#breakout.direction)
  }

  getBreakout(): BreakoutSummary | null {
    const result = this.#breakout
    return result && { ...result, attempts: result.attempts.map(attempt => ({ ...attempt })) }
  }

  selectBreakout(startMs: number): void {
    if (startMs === this.#breakoutSelectionMs || !this.#breakout?.attempts.some(a => a.startMs === startMs)) return
    this.#breakoutSelectionMs = startMs
    this.#changed()
  }

  clearBreakout(): void {
    if (!this.#breakout) return
    this.#replaceBreakout(null)
    this.#prunePages()
    this.#changed()
  }

  defaultEntryLevels(): { upper: number, lower: number } | null {
    const { low, high } = this.#range ?? {}
    if (!low || !high) return null
    const tick = this.series!.tickSize
    const lo = ticks(low.price, tick)!
    const hi = ticks(high.price, tick)!
    // Inner half of the observed span, rounded outwards to whole ticks.
    // With no spread, use the two ticks adjacent to the only price.
    const inset = hi === lo ? -1 : Math.floor((hi - lo) / 4)
    const upper = priceFromTicks(hi - inset, tick)
    const lower = priceFromTicks(lo + inset, tick)
    if (upper <= lower || ticks(upper, tick) === null || ticks(lower, tick) === null) return null
    return { upper, lower }
  }

  setEntryTiming(upper: number, lower: number): void {
    if (!this.#range) throw new RangeError('Choose a range before comparing entry times.')
    if (this.#entryTiming && upper === this.#entryTiming.upper && lower === this.#entryTiming.lower) return
    this.#entryTiming = entryTiming(this.#data!, this.#range, upper, lower)
    this.#changed('entry')
  }

  dragEntryLevel(side: 'upper' | 'lower', value: number): void {
    if (!this.#entryTiming) return
    const { upper, lower } = this.#entryTiming
    const tick = this.series!.tickSize
    const nearest = Math.round(value / tick)
    const units = side === 'upper' ? Math.max(nearest, ticks(lower, tick)! + 1)
      : Math.min(nearest, ticks(upper, tick)! - 1)
    const level = priceFromTicks(units, tick)
    // At the limit of numeric precision adjacent ticks can coincide.
    if (ticks(level, tick) === null) return
    if (side === 'upper' && level > lower) this.setEntryTiming(level, lower)
    if (side === 'lower' && level < upper) this.setEntryTiming(upper, level)
  }

  getEntryTiming(): EntryTimingSummary | null {
    const result = this.#entryTiming
    return result && { ...result, cells: result.cells.map(cell => ({ ...cell })) }
  }

  clearEntryTiming(): void {
    if (!this.#entryTiming) return
    this.#entryTiming = null
    this.#changed('entry')
  }

  #readCandle(startMs: number, duration: number): CandleSummary | null {
    if (!this.#data) return null
    return readCandle(this.#data, startMs, duration, !!this.#options.quoteStream, this.#earliestMs,
      this.#changes.get(startMs, duration))
  }

  candleAt(startMs: number): CandleSummary | null {
    if (!this.#data) return null
    return readCandle(this.#data, startMs, this.#timeframeMs, !!this.#options.quoteStream, this.#earliestMs,
      this.receiptTime ? null : this.#changes.get(startMs, this.#timeframeMs), this.#preview)
  }

  get canMagnify(): boolean {
    return !!this.#data && supportsMagnifier(this.#timeframeMs, this.#data.series.baseMs)
  }

  magnifyAt(startMs: number, duration = 15 * MINUTE): MagnifiedCandle | null {
    return this.#data && magnify(this.#data, startMs, duration, this.#earliestMs, this.#breakout)
  }

  recordedSecondsAt(startMs: number): MagnifiedSecond[] | null {
    return this.#data && recordedSeconds(this.#data, startMs)
  }

  selectCandle(startMs: number): void {
    if (this.#detail?.seen) {
      if (this.#detail.startMs !== startMs) throw new RangeError('Release this pin before selecting another candle.')
      return
    }
    if (!this.bucket(startMs)) throw new RangeError('Choose an interval in displayed history.')
    this.#detail = null
    this.#selectedMs = startMs
    this.#prunePages()
    this.#candleCache = undefined
    this.#changed()
  }

  bucket(startMs: number, duration = this.#timeframeMs): Bucket | null {
    return (this.#preview ?? this.#data)?.bucket(startMs, duration) ?? null
  }

  /** Use the exact same cached minute as the range analyses, excluding previews. */
  acceptedMinute(startMs: number): Bucket | null {
    return this.#data?.bucket(startMs, MINUTE) ?? null
  }

  /** A missing leading slot makes the open provisional, a verified empty does not. */
  hasMinuteOpen(bucket: Bucket): boolean {
    return !!bucket.bar && endpoint(this.#data!, bucket, true) !== null
  }

  visible(overscan = 1): Bucket[] {
    if (this.displayFrontierMs === null) return []
    const { leftMs, spanMs } = this.viewport
    const duration = this.#timeframeMs
    const padding = overscan > 0 ? duration : 0
    const start = groupStart(leftMs, duration) - padding
    const buckets: Bucket[] = []
    for (let t = start; t < leftMs + spanMs + padding; t += duration) {
      const bucket = this.bucket(t)
      if (bucket) buckets.push(bucket)
    }
    return buckets
  }

  inspect(startMs: number, upper: number, lower: number): Inspection {
    if (this.#detail?.seen) {
      if (startMs !== this.#detail.startMs) throw new RangeError('Release this pin before selecting another candle.')
      this.setLevels(upper, lower)
    } else {
      if (this.receiptTime) throw new RangeError('Receipt times cannot establish provider order.')
      const group = this.bucket(startMs)
      if (group?.history) throw new RangeError('This candle has minute history without second-level evidence.')
      const live = this.#data?.liveBucket(startMs, this.#timeframeMs)
      if (!group?.bar || !live?.bar || live.state === 'forming') throw new RangeError('Choose a closed candle with prices.')
      const coveredFromMs = Math.max(startMs, this.liveFirstMs!)
      if (this.firstMs! > coveredFromMs) throw new RangeError('This candle starts outside the displayed history.')
      validateLevels(upper, lower, group.bar.open, this.series!.tickSize)
      const endMs = startMs + this.#timeframeMs
      this.#selectedMs = startMs
      this.#candleCache = undefined
      this.#coveredFromMs = coveredFromMs
      this.#detail = {
        startMs, endMs, upper, lower, originalUpper: upper, originalLower: lower,
        now: readEvidence(this.#data!, startMs, endMs, upper, lower), seen: null, changes: [], observationChange: null,
      }
      this.#changed()
    }
    return copyInspection(this.#detail.now.inspection)
  }

  setLevels(upper: number, lower: number): void {
    const detail = this.#detail
    if (!detail) throw new RangeError('Select a candle first.')
    const open = (detail.seen ?? detail.now).bar?.open
    if (open === undefined) throw new RangeError('This interval has no observed open.')
    validateLevels(upper, lower, open, this.series!.tickSize)
    this.#detail = reevaluate(detail, upper, lower, this.series!.tickSize)
    this.#changed()
  }

  restoreLevels(): void {
    const detail = this.#detail
    if (!detail?.seen) return
    this.#detail = reevaluate(detail, detail.originalUpper, detail.originalLower, this.series!.tickSize)
    this.#changed()
  }

  pin(): void {
    const detail = this.#detail
    if (!detail || !this.canPin) return
    const { startMs, endMs, upper, lower } = detail
    const seen = readEvidence(this.#data!, startMs, endMs, upper, lower)
    this.#changes.pin(startMs, endMs - startMs)
    this.#candleCache = undefined
    this.#detail = { ...detail, originalUpper: upper, originalLower: lower, seen, now: seen, observationChange: null }
    this.#changed()
  }

  clearPin(): void {
    const detail = this.#detail
    if (!detail?.seen) return
    this.#detail = detail.endMs - detail.startMs === this.#timeframeMs && detail.now.bar
      ? { ...detail, seen: null, changes: [], observationChange: null } : null
    this.#selectedMs = this.#detail?.startMs ?? null
    this.#candleCache = undefined
    this.#changes.release()
    this.#changed()
  }

  clearSelection(): void {
    if (this.#detail?.seen || this.#selectedMs === null) return
    this.#selectedMs = null
    this.#prunePages()
    this.#candleCache = undefined
    this.#detail = null
    this.#changed()
  }

  #initialView(): Viewport {
    return { leftMs: 0, spanMs: Math.min(this.#initialCount * this.#timeframeMs, this.#maxSpan()), following: true }
  }

  #prunePages(): void {
    if (!this.#data?.pages.overCapacity) return
    const keep = []
    if (this.#range) keep.push({ first: this.#contextStart(), end: this.#range.endMs })
    if (this.#selectedMs !== null) keep.push({ first: this.#selectedMs, end: this.#selectedMs + this.#timeframeMs })
    if (this.#rangeDraftMs !== null) keep.push({ first: this.#rangeDraftMs, end: this.#rangeDraftMs + 1 })
    this.#data.pages.prune(this.#view, keep)
  }

  #maxSpan(): number {
    // Bound the number of on-demand reads even when zooming out a full day.
    return this.#timeframeMs < MINUTE ? 1_440 * this.#timeframeMs : DAY + 3 * this.#timeframeMs
  }

  #windowAt(anchor: number, preview = true) {
    const end = preview ? this.#displayEnd(false)! : this.#acceptedEndMs!
    if (this.#timeframeMs < MINUTE || this.minuteFrontierMs === null) {
      return { first: preview ? this.firstMs! : this.liveFirstMs!, end }
    }
    const window = this.#data!.windowAt(anchor)
    if (preview && window.end === this.minuteFrontierMs) window.end = end
    return window
  }

  #clamp(view: Viewport, anchor = view.leftMs + view.spanMs / 2, preview = !view.following): Viewport {
    const frontier = preview ? this.#displayEnd(false) : this.#acceptedEndMs
    if (frontier === null) return view
    const { first, end } = this.#windowAt(view.following ? frontier : anchor, preview)
    const tf = this.#timeframeMs
    let { spanMs } = view
    if (tf < MINUTE && view.following) {
      // A delayed next quote can close one observation followed by a long
      // gap. Widen only until the user's requested span has a price again.
      spanMs = this.#secondsZoomMs ?? this.#initialCount * tf
      const last = preview ? this.lastPriceMs : this.#data!.liveLastPriceMs
      if (this.#options.quoteStream && last !== null) {
        spanMs = Math.max(spanMs, groupStart(frontier, tf) + 3 * tf - groupStart(last, tf))
      }
    }
    return clampView({ ...view, spanMs: Math.min(spanMs, this.#maxSpan()) }, tf, first, end)
  }

  fit(count: number): void {
    if (!Number.isFinite(count) || count < 1 || this.#destroyed) return
    this.#initialCount = count
    this.#initialFit = true
    this.#secondsZoomMs = null
    this.#view = this.#clamp(this.#initialView())
    this.#changed()
  }

  setTimeframe(ms: number): void {
    if (this.#destroyed || ms === this.#timeframeMs) return
    validateTimeframe(ms, this.series)
    const { leftMs, spanMs, following } = this.viewport
    // Keep ordinary minute switches anchored to the same UTC window. Refit
    // for seconds and for large changes to or from a 30m or longer chart.
    const refit = this.#timeframeMs < MINUTE || ms < MINUTE
      || (this.#timeframeMs >= 30 * MINUTE && spanMs > 2 * this.#initialCount * ms)
      || (ms >= 30 * MINUTE && spanMs < 6 * ms)
    this.#timeframeMs = ms
    this.#secondsZoomMs = null
    this.#initialFit = refit && following
    if (!this.#detail?.seen) {
      this.#detail = null
      this.#selectedMs = null
      this.#candleCache = undefined
    }
    const nextSpan = refit ? this.#initialView().spanMs : Math.max(spanMs, 6 * ms)
    this.#view = this.#clamp({ leftMs: leftMs + (spanMs - nextSpan) / 2, spanMs: nextSpan, following })
    this.#changed()
  }

  pan(dx: number, width: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(width) || width <= 0 || this.displayFrontierMs === null) return
    this.#initialFit = false
    const { leftMs, spanMs } = this.viewport
    this.#view = this.#clamp({ leftMs: leftMs - dx * spanMs / width, spanMs, following: false }, leftMs + spanMs / 2)
    this.#changed()
    if (dx !== 0) this.requestHistory(dx > 0)
  }

  zoom(oldX: number, newX: number, factor: number, width: number): void {
    if (![oldX, newX, factor, width].every(Number.isFinite) || factor <= 0 || width <= 0 || this.displayFrontierMs === null) return
    this.#initialFit = false
    const view = this.viewport
    const { leftMs, spanMs } = view
    const { first, end } = this.#windowAt(leftMs + spanMs / 2)
    const capped = Math.min(factor, this.#maxSpan() / spanMs)
    this.#view = zoomView(view, this.#timeframeMs, first, end, oldX, newX, capped, width)
    if (this.#timeframeMs < MINUTE) this.#secondsZoomMs = this.#view.spanMs
    this.#changed()
    if (factor > 1 || oldX !== newX) this.requestHistory(newX >= oldX)
  }

  // Navigation is the only trigger. On the way back, request the page
  // ending one day after the loaded edge, or at the next resident region.
  requestHistory(earlier: boolean): void {
    if (this.#timeframeMs < MINUTE || !this.#options.onHistoryEdge || this.minuteFrontierMs === null
      || MINUTE % this.series!.baseMs) return
    const { leftMs, spanMs } = this.#view
    const { first, end } = this.#data!.windowAt(leftMs + spanMs / 2)
    const margin = Math.min(spanMs / 4, DAY / 12)
    if (earlier && leftMs - groupStart(first, this.#timeframeMs) <= margin) {
      this.#options.onHistoryEdge(this.#data!.pages.boundary(first), 'left')
    } else if (!earlier && end < this.minuteFrontierMs && end - leftMs - spanMs <= margin) {
      this.#options.onHistoryEdge(end + DAY, 'right')
    }
  }

  locate(ms: number): void {
    if (!Number.isFinite(ms) || this.displayFrontierMs === null) return
    this.#initialFit = false
    const { spanMs } = this.viewport
    this.#view = this.#clamp({ leftMs: ms - spanMs / 2, spanMs, following: false })
    this.#changed()
  }

  goLive(): void {
    if (this.#destroyed) return
    this.#view = this.#clamp({ ...this.#view, following: true })
    this.#changed()
  }

  destroy(): void {
    if (this.#destroyed) return
    this.#destroyed = true
    ++this.#generation
    this.#revoke?.()
    this.#revoke = undefined
    try { this.#options.onDestroy?.() }
    finally {
      this.#options = { timeframeMs: this.#timeframeMs }
      this.#changed = () => {}
      this.#preview = undefined
      this.#data = null
      this.#changes = new Changes()
      this.#detail = null
      this.#resetRange()
      this.#rangeDraftMs = this.#selectedMs = null
      this.#candleCache = undefined
    }
  }
}
