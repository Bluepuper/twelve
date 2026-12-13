import { capture, captureSnapshot, Changes, observationChange } from './changes.js'
import { Data, DAY, DURATIONS, validSeries, type Update } from './data.js'
import { copyInspection, readEvidence, reevaluate, refresh, validateLevels } from './inspections.js'
import { boundary, copyRange, measure, readCandle } from './measure.js'
import { clampView, groupStart, zoomView } from './scales.js'
import type {
  Bucket, CandleSummary, ChartOptions, Detail, Inspection, RangeReason, RangeSummary, Series, SeriesInput, Status, Viewport,
} from './types.js'

function validateTimeframe(ms: number, series: Series | null): void {
  if (!DURATIONS.includes(ms) || (series && ms % series.baseMs !== 0)) {
    throw new RangeError('Choose 1m, 5m or 15m divisible by the series resolution.')
  }
}

// A host can retain any individual callback indefinitely. Invalidating a
// connection must also sever that callback's reference to the chart owner.
function connection(delegate: SeriesInput | null) {
  const input: SeriesInput = {
    setHistory: snapshot => delegate?.setHistory(snapshot) ?? false,
    setMinutes: history => delegate?.setMinutes(history) ?? false,
    push: event => delegate?.push(event),
    disconnected: () => delegate?.disconnected(),
  }
  return { input, revoke: () => { delegate = null } }
}

/** The host owns connections. Only the latest live handle can commit to this state. */
export class ChartState {
  #options: ChartOptions
  #changed: () => void
  #revoke?: () => void
  #data: Data | null = null
  #status: Status = { state: 'loading' }
  #timeframeMs: number
  #view: Viewport
  #initialCount = 48
  #initialFit = true
  #detail: Detail | null = null
  #selectedMs: number | null = null
  #candleCache: CandleSummary | null | undefined
  #changes = new Changes()
  #range: RangeSummary | null = null
  #rangeDraftMs: number | null = null
  #earliestMs = Infinity
  #coveredFromMs = 0
  #generation = 0
  #destroyed = false

  constructor(options: ChartOptions, changed: () => void = () => {}) {
    validateTimeframe(options.timeframeMs, null)
    this.#options = options
    this.#changed = changed
    this.#timeframeMs = options.timeframeMs
    this.#view = this.#initialView()
  }

  get series(): Series | null { return this.#data?.series ?? null }
  get status(): Status { return this.#status }
  get viewport(): Viewport { return this.#view }
  get timeframeMs(): number { return this.#timeframeMs }
  get detail(): Detail | null { return this.#detail }
  get frontierMs(): number | null { return this.#data?.cursor?.closedBeforeMs ?? null }
  get displayFrontierMs(): number | null { return this.#data?.displayFrontierMs ?? null }
  get firstMs(): number | null { return this.#data?.displayFirstMs ?? null }
  get liveFirstMs(): number | null { return this.#data?.firstMs ?? null }
  get lastPrice(): number | null { return this.#data?.lastPrice ?? null }
  get lastPriceMs(): number | null { return this.#data?.lastPriceMs ?? null }
  get range(): RangeSummary | null { return this.#range }
  get rangeDraftMs(): number | null { return this.#rangeDraftMs }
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
    if (!detail || detail.seen || !detail.now.bar || first === null) return false
    const bucket = this.#data?.bucket(detail.startMs, detail.endMs - detail.startMs)
    return !!bucket?.bar && !bucket.history && first <= this.#coveredFromMs
  }

  setSeries(series: Series): SeriesInput {
    if (this.#destroyed) throw new Error('Chart destroyed.')
    if (!validSeries(series, this.#timeframeMs)) throw new RangeError('Invalid symbol, base interval or tick size.')
    this.#revoke?.()
    const previous = this.series
    const same = previous && previous.symbol === series.symbol
      && previous.tickSize === series.tickSize && previous.baseMs === series.baseMs
    const removed = !same && !!this.#detail?.seen
    const rangeRemoved = !same && this.#range !== null
    if (!same) {
      this.#data = new Data(series, this.#options.quoteStream === true)
      this.#changes = new Changes()
      this.#selectedMs = this.#rangeDraftMs = null
      this.#candleCache = undefined
      this.#range = null
      this.#earliestMs = Infinity
      this.#detail = null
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
      this.#status = { state: 'stale' }
      this.#changed()
      if (current()) this.#options.onStatus?.({ state: 'stale' })
      if (current()) this.#options.onResync?.()
    }
    const publish = (update: Update, history: boolean, prior: ReturnType<typeof capture>, oldEnd: number | null) => {
      this.#status = { state: 'live' }
      this.#earliestMs = Math.min(this.#earliestMs, this.firstMs!)
      this.#changes.commit(this.#data!, prior, history && oldEnd !== null ? 'recovery' : 'stream')
      const expired = this.#onCommit(update, history)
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
      setMinutes: history => {
        if (!valid()) return false
        const prior = capture(this.#data!)
        if (!this.#data!.setMinutes(history)) return false
        this.#earliestMs = Math.min(this.#earliestMs, this.firstMs!)
        this.#changes.commit(this.#data!, prior, 'history')
        this.#candleCache = undefined
        const reason = this.#refreshRange(prior.first)
        this.#view = this.#clamp(this.#initialFit ? this.#initialView() : this.#view)
        this.#initialFit = false
        this.#changed()
        if (reason && valid()) this.#notifyRange(reason)
        return true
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
    this.#status = { state: this.displayFrontierMs === null ? 'loading' : 'stale' }
    this.#changed()
    if (rangeRemoved && valid()) this.#notifyRange('series')
    if (removed && valid()) this.#options.onPinCleared?.('series')
    if (valid()) this.#options.onStatus?.({ ...this.#status })
    return input
  }

  #onCommit(update: Update, history: boolean): boolean {
    this.#candleCache = undefined
    if (this.#selectedMs !== null && this.#selectedMs + this.#timeframeMs <= this.firstMs!) this.#selectedMs = null
    this.#view = this.#clamp(this.#view)
    const detail = this.#detail
    if (!detail) return false
    if (this.liveFirstMs! > this.#coveredFromMs) {
      this.#detail = null
      this.#selectedMs = null
      this.#changes.release()
      return !!detail.seen
    }
    const t = update.touchedMs
    if (history || (t !== undefined && t >= detail.startMs && t < detail.endMs)) {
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

  #refreshRange(oldFirst: number | null, update?: Update, oldEnd?: number | null): RangeReason | null {
    if (!this.#range) return null
    const { startMs, endMs } = this.#range
    const first = this.firstMs!
    if (endMs <= first) {
      this.#range = null
      return 'expired'
    }
    if (update) {
      const t = update.touchedMs
      const touched = t !== undefined && startMs <= t && t < endMs
      const advanced = oldEnd !== this.frontierMs && oldEnd! < endMs && this.frontierMs! > startMs
      const trimmed = oldFirst !== first && first > startMs
      if (!touched && !advanced && !trimmed) return null
    }
    const next = measure(this.#data!, startMs, endMs, !!this.#options.quoteStream, this.#earliestMs)
    // The measured fields can stay identical even when the order of hits reverses.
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
    if (this.firstMs === null || endMs <= this.firstMs || startMs >= this.displayFrontierMs!) {
      throw new RangeError('Choose a range overlapping displayed history.')
    }
    this.#range = measure(this.#data!, startMs, endMs, !!this.#options.quoteStream, this.#earliestMs)
    this.#rangeDraftMs = null
    this.#changed()
    this.#notifyRange('set')
  }

  getRange(): RangeSummary | null { return this.#range && copyRange(this.#range) }

  clearRange(): void {
    const active = this.#range !== null
    if (!active && this.#rangeDraftMs === null) return
    this.#rangeDraftMs = null
    this.#range = null
    this.#changed()
    if (active) this.#notifyRange('clear')
  }

  setRangeDraft(ms: number | null): void {
    if (ms !== null) boundary(ms, this.#data)
    if (ms === this.#rangeDraftMs) return
    this.#rangeDraftMs = ms
    this.#changed()
  }

  #readCandle(startMs: number, duration: number): CandleSummary | null {
    if (!this.#data) return null
    return readCandle(this.#data, startMs, duration, !!this.#options.quoteStream, this.#earliestMs,
      this.#changes.get(startMs, duration))
  }

  candleAt(startMs: number): CandleSummary | null {
    return this.#readCandle(startMs, this.#timeframeMs)
  }

  selectCandle(startMs: number): void {
    if (this.#detail?.seen) {
      if (this.#detail.startMs !== startMs) throw new RangeError('Release this pin before selecting another candle.')
      return
    }
    if (!this.bucket(startMs)) throw new RangeError('Choose an interval in displayed history.')
    this.#detail = null
    this.#selectedMs = startMs
    this.#candleCache = undefined
    this.#changed()
  }

  bucket(startMs: number, duration = this.#timeframeMs): Bucket | null {
    return this.#data?.bucket(startMs, duration) ?? null
  }

  visible(overscan = 1): Bucket[] {
    if (this.displayFrontierMs === null) return []
    const { leftMs, spanMs } = this.#view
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
    this.#candleCache = undefined
    this.#detail = null
    this.#changed()
  }

  #initialView(): Viewport {
    return { leftMs: 0, spanMs: this.#initialCount * this.#timeframeMs, following: true }
  }

  #clamp(view: Viewport): Viewport {
    const first = this.firstMs
    const frontier = this.displayFrontierMs
    return first === null || frontier === null ? view : clampView(view, this.#timeframeMs, first, frontier)
  }

  fit(count: number): void {
    if (!Number.isFinite(count) || count < 1 || this.#destroyed) return
    this.#initialCount = count
    this.#initialFit = true
    this.#view = this.#clamp(this.#initialView())
    this.#changed()
  }

  setTimeframe(ms: number): void {
    if (this.#destroyed || ms === this.#timeframeMs) return
    validateTimeframe(ms, this.series)
    this.#timeframeMs = ms
    this.#initialFit = false
    if (!this.#detail?.seen) {
      this.#detail = null
      this.#selectedMs = null
      this.#candleCache = undefined
    }
    const { leftMs, spanMs, following } = this.#view
    const nextSpan = Math.max(spanMs, 6 * ms)
    this.#view = this.#clamp({ leftMs: leftMs + (spanMs - nextSpan) / 2, spanMs: nextSpan, following })
    this.#changed()
  }

  pan(dx: number, width: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(width) || width <= 0 || this.displayFrontierMs === null) return
    this.#initialFit = false
    const { leftMs, spanMs } = this.#view
    this.#view = this.#clamp({ leftMs: leftMs - dx * spanMs / width, spanMs, following: false })
    this.#changed()
  }

  zoom(oldX: number, newX: number, factor: number, width: number): void {
    const frontier = this.displayFrontierMs
    if (![oldX, newX, factor, width].every(Number.isFinite) || factor <= 0 || width <= 0 || frontier === null) return
    this.#initialFit = false
    this.#view = zoomView(this.#view, this.#timeframeMs, this.firstMs!, frontier, oldX, newX, factor, width)
    this.#changed()
  }

  locate(ms: number): void {
    if (!Number.isFinite(ms) || this.displayFrontierMs === null) return
    this.#initialFit = false
    const { spanMs } = this.#view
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
      this.#data = null
      this.#changes = new Changes()
      this.#range = this.#detail = null
      this.#rangeDraftMs = this.#selectedMs = null
      this.#candleCache = undefined
    }
  }
}
