import { priceRange, priceStep, priceY, timeX, xTime, yPrice } from '../core/index.js'
import type { Bar, Bucket, ChartState, Range } from '../core/index.js'
import { badge, bold, candle, clamp, font, gapBand, line, palette, surface } from './canvas.js'
import { BreakoutLine } from './breakout-line.js'
import { price } from './format.js'
import type { ChartTime } from './time.js'

export type PointerMark = { x: number, y: number } | { timeMs: number, located?: boolean }
type Guide = { timeMs: number, price?: number }
export type Reading = {
  timeMs: number, bar: Bar | null, status: string, pointerPrice?: string, history?: Bucket['history']
  coverage?: string, durationMs?: number, partialStart?: true
}
const { grid, axis, accent, ink, up, down } = palette

/** Wait for a published, observed or preview price to establish the scale. */
function waitingForHistory(ctx: CanvasRenderingContext2D, w: number, h: number, message: string): void {
  ctx.save()
  ctx.font = '500 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif'
  const width = Math.min(w, ctx.measureText(message).width + 20)
  ctx.fillStyle = '#fff'
  ctx.fillRect((w - width) / 2, h / 2 - 13, width, 26)
  ctx.textAlign = 'center'
  ctx.fillStyle = axis
  ctx.fillText(message, w / 2, h / 2, Math.max(1, width - 20))
  ctx.restore()
}

// Use only multiples of the displayed duration. A 5m tick, for example,
// would fall between the centers of 3m candles.
export const timeSteps = [
  ...[1, 2, 5, 10, 15, 20, 30].map(s => s * 1000),
  ...[1, 2, 3, 5, 6, 10, 15, 30, 60, 120, 180, 240, 360, 480, 720, 1440, 2880, 4320, 7200, 10080, 20160]
    .map(m => m * 60_000),
]

const coverageLabel = { forming: 'Forming', incomplete: 'Incomplete', sparse: 'Sparse quotes', complete: '' }

function reading(bucket: Bucket): Reading {
  const coverage = coverageLabel[bucket.state]
  if (bucket.partialStart) {
    return { timeMs: bucket.startMs, bar: bucket.bar, history: bucket.history, coverage,
      partialStart: true, status: 'Partial start' }
  }
  if (bucket.history) {
    const source = bucket.history === 'mixed' ? 'Mixed' : 'History'
    return { timeMs: bucket.startMs, bar: bucket.bar, history: bucket.history, coverage,
      status: bucket.history === 'mixed' && bucket.state === 'forming' ? 'Forming'
        : bucket.stale ? 'Stale history' : source }
  }
  return {
    timeMs: bucket.startMs, bar: bucket.bar,
    status: coverage || (bucket.bar ? '' : 'No trades'),
  }
}

export class Plot {
  plotWidth = 0
  plotHeight = 0
  readonly breakoutLine = new BreakoutLine()
  private range?: Range
  private gutter = 0

  constructor(readonly canvas: HTMLCanvasElement, private picker: HTMLElement, private quotes = false) {}

  reset(): void {
    this.breakoutLine.reset()
    this.range = undefined
    this.gutter = 0
    this.plotWidth = this.plotHeight = 0
  }

  get priceScale(): Range | undefined { return this.range }

  draw(state: ChartState, dpr: number, zone: ChartTime, mark: PointerMark | null, holdRange: boolean, guide?: Guide) {
    this.breakoutLine.reset()
    const tf = state.timeframeMs
    const seconds = tf < 60_000
    const waiting = (this.quotes || seconds) && state.displayFrontierMs === null
    this.canvas.classList.toggle('wc-waiting', waiting)
    const s = surface(this.canvas, dpr)
    if (!s) return
    const { ctx, width, height } = s
    const view = state.viewport
    const detail = state.candle
    const tick = state.series?.tickSize ?? .01
    const fmt = (v: number) => price(v, tick)
    const buckets = state.visible(1)
    const last = state.lastPrice
    let low = Infinity, high = -Infinity
    let latest: Bucket | undefined
    let partialStart = false
    for (const bucket of buckets) {
      if (bucket.startMs + tf <= view.leftMs || bucket.startMs >= view.leftMs + view.spanMs) continue
      if (!bucket.bar) continue
      if (bucket.partialStart) partialStart = true
      low = Math.min(low, bucket.bar.low)
      high = Math.max(high, bucket.bar.high)
      latest = bucket
    }
    // Published OHLC can own the minute containing a delayed live quote.
    // Keep the independent live marker on scale while following.
    if (state.previewing && view.following && last !== null) {
      low = Math.min(low, last)
      high = Math.max(high, last)
    }
    const next = low <= high ? priceRange(low, high, tick) : this.range ?? priceRange(last ?? 0, last ?? 0, tick)
    const range = this.range = holdRange && this.range ? {
      min: Math.min(this.range.min, next.min), max: Math.max(this.range.max, next.max),
    } : next
    // Reserve a stable gutter for the series. It can grow to fit wider magnitudes.
    ctx.font = bold
    this.gutter = Math.max(this.gutter,
      ...[range.min, range.max, last ?? 0].map(n => Math.ceil(ctx.measureText(fmt(n)).width + 26)))
    const w = this.plotWidth = Math.max(1, width - Math.max(this.gutter, width < 480 ? 66 : 78))
    const h = this.plotHeight = Math.max(1, height - 37)
    if (waiting) {
      waitingForHistory(ctx, w, h, seconds ? 'Waiting for observed seconds'
        : state.status.state === 'stale' ? 'Waiting for a connection' : 'Waiting for prices…')
      return {
        info: undefined, partialStart,
        metrics: { width, height, plotWidth: w, plotHeight: h, visibleCount: 0, ...range, ...view },
      }
    }
    const tx = (t: number) => timeX(t, view, w)
    const py = (v: number) => priceY(v, range, h)
    const pitch = w * tf / view.spanMs
    const rightX = w + (width - w) / 2
    const bottomY = h + 17.5
    let info: Reading | undefined
    if (detail && state.detail) {
      // A repaired selection follows the published candle. A pin still
      // reads the observations in its strip, which may lack the open.
      const { seen, now } = state.detail
      const historical = detail.source === 'history' || detail.source === 'mixed'
      const label = this.quotes ? (seen ? 'Pinned quotes' : 'Received quotes') : 'Observations'
      const selected = this.quotes ? state.bucket(detail.startMs, detail.endMs - detail.startMs) : null
      if (!seen && now.partialStart && selected?.history && !selected.partialStart) info = reading(selected)
      else info = { timeMs: detail.startMs, durationMs: detail.endMs - detail.startMs, bar: now.bar,
        partialStart: now.partialStart, status: detail.partialStart ? 'Partial start'
          : historical || state.receiptTime ? label : selected ? coverageLabel[selected.state] : '' }
    } else if (latest) info = reading(latest)
    const point = mark && ('timeMs' in mark ?
      { x: tx(mark.timeMs + tf / 2), y: py(state.bucket(mark.timeMs)?.bar?.close ?? (range.min + range.max) / 2) } : mark)
    let cross: { x: number, y: number, time: string, price: string } | undefined
    if (point && point.x >= 0 && point.x < w && point.y >= 0 && point.y < h) {
      const t = Math.floor(xTime(point.x, view, w) / tf) * tf
      const bucket = state.bucket(t)
      const q = fmt(Math.round(yPrice(point.y, range, h) / tick) * tick)
      const located = mark && 'timeMs' in mark && mark.located && guide
      if (!located) cross = { x: tx(t + tf / 2), y: point.y, time: zone.clock(t, seconds), price: q }
      info = { ...(bucket ? reading(bucket) : { timeMs: t, bar: null, status: 'No data' }), pointerPrice: located ? undefined : q }
    }
    const selectX = detail ? tx((detail.startMs + detail.endMs) / 2) : -Infinity
    const selected = !!detail && selectX >= 0 && selectX < w
    const selectedWidth = detail ? Math.max(3, tx(detail.endMs) - tx(detail.startMs)) : 0
    const measurement = state.range
    if (measurement) {
      const from = Math.max(0, tx(measurement.startMs))
      const to = Math.min(w, tx(measurement.endMs))
      if (to > from) {
        ctx.fillStyle = '#edf3ff'
        ctx.fillRect(from, 0, to - from, h)
      }
    }
    if (detail) {
      // A pinned hour can span the entire seconds view. Clip the highlight
      // to the plot even if neither endpoint is on screen.
      const from = Math.max(0, selectX - selectedWidth / 2)
      const to = Math.min(w, selectX + selectedWidth / 2)
      ctx.fillStyle = '#e5eeff'
      if (to > from) ctx.fillRect(from, 0, to - from, h)
    }
    if (selected) {
      ctx.fillStyle = accent
      ctx.fillRect(selectX - Math.min(16, selectedWidth) / 2, h - 3, Math.min(16, selectedWidth), 3)
    }
    ctx.font = font
    const selectedTime = detail && selected ? zone.clock(detail.startMs, detail.endMs - detail.startMs < 60_000) : ''
    const guideTime = guide ? zone.clock(guide.timeMs, seconds || guide.timeMs % 60_000 !== 0, guide.timeMs % 1000 !== 0) : ''
    const timeWidth = Math.ceil(Math.max(...[seconds ? '00:00:00' : '00:00', selectedTime, guideTime]
      .map(label => ctx.measureText(label).width)) + 18)
    const minStep = (timeWidth + (w < 320 ? 12 : 22)) * view.spanMs / w
    const interval = timeSteps.find(ms => ms >= minStep && ms % tf === 0) ?? 30 * 86_400_000
    // Only labels yield to a longer offset. Candle coordinates and gestures keep the full plot.
    const timeRight = Math.min(w, this.picker.offsetLeft - 4)
    const labelX = (x: number) => clamp(x, timeWidth / 2 + 2, timeRight - timeWidth / 2 - 2)
    const selX = labelX(selectX)
    const guideX = guide ? tx(guide.timeMs) : -Infinity
    const showGuide = !cross && guideX >= 0 && guideX <= w
    const cursorX = labelX(cross?.x ?? guideX)
    const axisY = (y: number) => clamp(y, 12, h - 12)
    const lastY = last === null ? -Infinity : axisY(py(last))
    let crossY = cross ? axisY(cross.y) : -Infinity
    if (state.previewing && cross && last !== null && Math.abs(crossY - lastY) <= 23) {
      const offset = crossY < lastY ? -24 : 24
      const y = lastY + offset
      crossY = y === axisY(y) ? y : lastY - offset
      if (cross.price === fmt(last) || crossY !== axisY(crossY)) crossY = -Infinity
    }
    const breakout = state.breakout
    const levelY = !breakout || breakout.level > range.max ? -Infinity
      : breakout.level < range.min ? Infinity : clamp(py(breakout.level), 0, h)
    const levelLabelY = breakout ? axisY(levelY) : -Infinity
    ctx.textAlign = 'center'
    // A sparse series can have just one quote candle, between widely spaced
    // ticks on a phone. Reserve its timestamp until an inspection takes over.
    const quoteX = (this.quotes || seconds) && !cross && !showGuide && !selected && latest ? tx(latest.startMs + tf / 2) : -Infinity
    const showQuoteTime = quoteX >= 0 && quoteX < w
    // Start the clock grid at the first actual candle opening on or after
    // display midnight. A fractional offset can put midnight inside a candle.
    const shift = Math.floor(zone.minutes * 60_000 / tf) * tf
    const firstTick = Math.ceil((view.leftMs - tf / 2 + shift) / interval) * interval - shift
    for (let t = firstTick; t < view.leftMs + view.spanMs; t += interval) {
      const x = tx(t + tf / 2)
      if (x < timeWidth / 2 || x > w - timeWidth / 2) continue
      line(ctx, x, 0, x, h, grid)
      if (x > timeRight - timeWidth / 2) continue
      if (((cross || showGuide) && Math.abs(x - cursorX) < timeWidth) || (selected && Math.abs(x - selX) < timeWidth)
        || (showQuoteTime && Math.abs(x - labelX(quoteX)) < timeWidth)) continue
      ctx.fillStyle = axis
      const newDay = this.quotes && zone.dayNumber(t) !== zone.dayNumber(t - tf)
      ctx.fillText(newDay ? zone.dayLabel(t) : zone.clock(t, seconds), x, bottomY)
    }
    ctx.fillStyle = axis
    if (showQuoteTime && latest) ctx.fillText(zone.clock(latest.startMs, seconds), labelX(quoteX), bottomY)
    const step = priceStep(range, h, tick, 30)
    const first = Math.ceil(range.min / step)
    const count = Math.ceil((range.max - range.min) / step)
    for (let i = 0; i <= count; i++) {
      const p = (first + i) * step
      const y = py(p)
      if (y < 8 || y > h - 8) continue
      line(ctx, 0, y, w, y, grid)
      if (Math.abs(y - lastY) < 23 || Math.abs(y - levelLabelY) < 23
        || Math.abs(y - crossY) < 23) continue
      ctx.fillStyle = axis
      ctx.fillText(fmt(p), rightX, y)
    }
    line(ctx, w, 0, w, h, grid)
    line(ctx, 0, h, w, h, grid)
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, w, h)
    ctx.clip()
    for (const bucket of buckets) {
      const x = tx(bucket.startMs + tf / 2)
      if (bucket.state === 'incomplete') {
        if (!bucket.bar) gapBand(ctx, x - pitch / 2, 0, pitch, h)
        ctx.fillStyle = bucket.bar ? '#bd730b' : '#d76451'
        ctx.fillRect(x - pitch / 2 + 1, h - 3, Math.max(1, pitch - 2), 3)
      }
    }
    if (last !== null && last >= range.min && last <= range.max) {
      line(ctx, 0, py(last), w, py(last), '#8f9fb5', [3, 4])
    }
    for (const bucket of buckets) {
      const bar = bucket.bar
      if (!bar) continue
      const x = tx(bucket.startMs + tf / 2)
      candle(s, x, py, pitch, bar, bar.close >= bar.open ? up : down, bucket.partialStart)
      if (bucket.partialStart) {
        // Keep the missing open distinct from the forming dot and gap underline.
        const y = h - 17
        ctx.fillStyle = palette.partial
        ctx.beginPath()
        ctx.moveTo(x, y - 4)
        ctx.lineTo(x + 4, y)
        ctx.lineTo(x, y + 4)
        ctx.lineTo(x - 4, y)
        ctx.fill()
      }
      if (bucket.state === 'forming') {
        ctx.fillStyle = accent
        ctx.beginPath()
        ctx.arc(x, h - 7, 2.5, 0, 2 * Math.PI)
        ctx.fill()
      }
    }
    if (!latest) {
      ctx.fillStyle = axis
      ctx.fillText(state.displayFrontierMs === null ? 'Waiting for history' : 'No prices in view', w / 2, h / 2)
    }
    if (measurement) {
      // Boundaries use UTC times directly, never the center of a display
      // bucket. A range can therefore start and end inside a single candle.
      const left = tx(measurement.startMs)
      const right = tx(measurement.endMs)
      ctx.fillStyle = '#8aaffc'
      ctx.fillRect(clamp(left, 0, w), 0, clamp(right, 0, w) - clamp(left, 0, w), 2)
      for (const x of [left, right]) {
        if (x < 0 || x > w) continue
        line(ctx, x, 0, x, h, '#6d97f1')
        ctx.fillStyle = accent
        ctx.fillRect(x - 2, 0, 4, 10)
      }
    }
    if (breakout) this.breakoutLine.draw(ctx, state, levelY, w, h)
    if (state.rangeDraftMs !== null) {
      const first = tx(state.rangeDraftMs)
      line(ctx, first, 0, first, h, accent)
      if (showGuide) {
        ctx.fillStyle = '#2364ed1a'
        ctx.fillRect(first, 0, guideX - first, h)
      }
    }
    if (showGuide && guide) {
      line(ctx, guideX, 0, guideX, h, accent, [4, 3])
      if (guide.price !== undefined) {
        ctx.fillStyle = accent
        ctx.beginPath()
        ctx.arc(guideX, py(guide.price), 4, 0, Math.PI * 2)
        ctx.fill()
      }
    }
    if (cross) {
      line(ctx, cross.x, 0, cross.x, h, '#5975aa', [4, 4])
      line(ctx, 0, cross.y, w, cross.y, '#5975aa', [4, 4])
    }
    ctx.restore()
    ctx.font = bold
    // Keep the live quote fixed at its own price. Only suppress the level's
    // gutter label on collision, leaving the line and its hit target together.
    const separate = Math.abs(lastY - levelLabelY) > 23
    if (last !== null && (state.previewing || separate) && Math.abs(lastY - crossY) > 23) {
      const prefix = last > range.max ? '↑' : last < range.min ? '↓' : ''
      badge(ctx, prefix + fmt(last), rightX, lastY, ink, '#fff', width - w - 9)
    }
    if (breakout && (!state.previewing || separate) && Math.abs(levelLabelY - crossY) > 23) {
      const prefix = levelY < 0 ? '↑' : levelY > h ? '↓' : ''
      const value = prefix + fmt(breakout.level)
      const label = ctx.measureText(value).width <= width - w - 17 ? value : prefix + 'Level'
      badge(ctx, label, rightX, levelLabelY, palette.lower, '#fff', width - w - 9)
    }
    if (detail && selected && ((!cross && !showGuide) || Math.abs(selX - cursorX) >= timeWidth)) {
      badge(ctx, selectedTime, selX, bottomY, accent, '#fff', timeWidth)
    }
    if (showGuide && guide) badge(ctx, guideTime, cursorX, bottomY, accent, '#fff', timeWidth)
    if (cross) {
      if (Number.isFinite(crossY)) badge(ctx, cross.price, rightX, crossY, accent, '#fff', width - w - 9)
      badge(ctx, cross.time, cursorX, bottomY, accent, '#fff', timeWidth)
    }
    return {
      info, partialStart,
      metrics: { width, height, plotWidth: w, plotHeight: h, visibleCount: buckets.length, ...range, ...view },
    }
  }
}
