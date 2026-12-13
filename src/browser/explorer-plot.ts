import { groupStart, priceRange, priceStep, priceY, timeX, yPrice } from '../core/index.js'
import type { ChartState, EntryTimingCell, Range, Viewport } from '../core/index.js'
import { badge, bold, candle, clamp, gapBand, line, palette, surface, type Surface } from './canvas.js'
import { price } from './format.js'
import { timeSteps } from './plot.js'
import { ChartTime } from './time.js'

const utc = new ChartTime()
const minute = 60_000
const tones = { upper: palette.upper, lower: '#6742a8', unknown: '#8a5405', ineligible: '#5e6574', neither: '#34568a' }
type Side = 'upper' | 'lower'
type Level = { side: Side, y: number, labelY: number }
export type Point = { x: number, y: number }

/** Keep just the background pixels. Moving a crosshair or dragging a line
 * over a full day does not require another walk through the minute buckets. */
export class ExplorerPlot {
  width = 0
  height = 0
  gutter = 0
  scale: Range | null = null
  private readonly background: HTMLCanvasElement
  private cache?: { view: Viewport, revision: number, width: number, height: number, dpr: number,
    frozen: boolean, upper?: number, lower?: number }
  private readonly times: { x: number, label: string }[] = []
  private readonly prices: { y: number, label: string }[] = []
  private levels: Level[] = []

  constructor(readonly canvas: HTMLCanvasElement, private readonly state: ChartState) {
    this.background = canvas.ownerDocument.createElement('canvas')
  }

  reset(): void {
    this.cache = undefined
    this.width = this.height = this.gutter = 0
    this.scale = null
    this.levels = []
    this.background.width = this.background.height = this.canvas.width = this.canvas.height = 0
  }

  hit({ x, y }: Point, touch: boolean): Level | undefined {
    let closest: Level | undefined
    let distance = touch ? 15 : x >= this.width ? 12 : 7
    for (const level of this.levels) {
      const d = Math.abs(y - (x >= this.width ? level.labelY : level.y))
      if (d <= distance) { closest = level; distance = d }
    }
    return closest
  }

  private paint(s: Surface, view: Viewport, frozen: Range | null): void {
    const { width, height, dpr } = s
    const { rangeRevision: revision, entryTiming: result } = this.state
    const cached = this.cache
    if (cached && cached.view === view && cached.revision === revision && cached.dpr === dpr &&
      cached.width === width && cached.height === height && (frozen ||
        (!cached.frozen && cached.upper === result?.upper && cached.lower === result?.lower))) return
    const tick = this.state.series!.tickSize
    const first = groupStart(view.leftMs, minute)
    const end = view.leftMs + view.spanMs
    let low = result?.lower ?? Infinity, high = result?.upper ?? -Infinity
    for (let t = first; t < end; t += minute) {
      const bar = this.state.acceptedMinute(t)?.bar
      if (!bar) continue
      low = Math.min(low, bar.low)
      high = Math.max(high, bar.high)
    }
    const scale = this.scale = frozen ?? (low <= high ? priceRange(low, high, tick) : null)
    const base = surface(this.background, dpr, s)!
    const { ctx } = base
    ctx.font = bold
    const gutter = scale ? Math.ceil(Math.max(...[scale.min, scale.max].map(p =>
      ctx.measureText(price(p, tick)).width)) + 24) : 0
    const w = this.width = Math.max(1, width - Math.min(width * .45, Math.max(66, gutter)))
    this.gutter = width - w
    const h = this.height = Math.max(1, height - 24)
    const pitch = minute * w / view.spanMs
    const x = (t: number) => timeX(t + minute / 2, view, w)
    const y = (p: number) => priceY(p, scale!, h)
    this.times.length = this.prices.length = 0
    const step = timeSteps.find(ms => ms >= minute && ms >= 62 * view.spanMs / w) ?? 86_400_000
    for (let t = Math.ceil(first / step) * step; t < end; t += step) {
      const px = x(t)
      if (px < 22 || px > w - 22) continue
      line(ctx, px, 0, px, h, palette.grid)
      this.times.push({ x: px, label: utc.clock(t) })
    }
    if (scale) {
      const step = priceStep(scale, h, tick, 32)
      const first = Math.ceil(scale.min / step)
      const count = Math.ceil((scale.max - scale.min) / step)
      for (let i = 0; i <= count; i++) {
        const p = (first + i) * step
        const py = y(p)
        if (py < 9 || py > h - 9) continue
        line(ctx, 0, py, w, py, palette.grid)
        this.prices.push({ y: py, label: price(p, tick) })
      }
    }
    line(ctx, 0, h, w, h, palette.grid)
    line(ctx, w, 0, w, h, palette.grid)
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, w, h)
    ctx.clip()
    let priced = false
    for (let t = first; t < end; t += minute) {
      const bucket = this.state.acceptedMinute(t)
      const bar = bucket?.bar
      const left = x(t) - pitch / 2
      if (bar) {
        priced = true
        candle(base, x(t), y, pitch, bar, bar.close >= bar.open ? palette.up : palette.down,
          !this.state.hasMinuteOpen(bucket))
      } else if (bucket?.state === 'complete' || bucket?.state === 'forming' || t >= this.state.minuteFrontierMs!) {
        ctx.fillStyle = '#f2f5f9'
        ctx.fillRect(left, 0, pitch, h)
      } else gapBand(ctx, left, 0, pitch, h)
      if (bucket?.state !== 'complete') {
        ctx.fillStyle = bucket?.state === 'forming' || t >= this.state.minuteFrontierMs! ? palette.accent :
          bar ? palette.partial : '#d76451'
        ctx.fillRect(left, h - 3, Math.max(1, pitch - 1), 3)
      }
    }
    if (!priced) {
      ctx.fillStyle = palette.axis
      ctx.textAlign = 'center'
      ctx.fillText('No observed prices', w / 2, h / 2, w)
    }
    ctx.restore()
    this.cache = { view, revision, width, height, dpr, frozen: !!frozen, upper: result?.upper, lower: result?.lower }
  }

  draw(dpr: number, view: Viewport, active: number, pointer: Point | null, cell: EntryTimingCell | undefined,
    frozen: Range | null): void {
    const s = surface(this.canvas, dpr)
    if (!s) { this.reset(); return }
    this.paint(s, view, frozen)
    const { ctx, width } = s
    const { width: w, height: h, scale } = this
    const { entryTiming: result } = this.state
    const tick = this.state.series!.tickSize
    const right = (width + w) / 2
    const x = (time: number) => timeX(time + minute / 2, view, w)
    const visible = (px: number) => px >= 0 && px < w
    const evidence = cell?.evidenceMs == null ? null : groupStart(cell.evidenceMs, minute)
    const tone = cell ? tones[cell.outcome] : palette.accent
    ctx.drawImage(this.background, 0, 0, width, s.height)
    ctx.textAlign = 'center'
    const cursor = x(active)
    const crossY = pointer && scale && visible(cursor) ? clamp(pointer.y, 11, h - 11) : -Infinity
    this.levels = []
    if (result && scale) {
      const upper = priceY(result.upper, scale, h)
      const lower = priceY(result.lower, scale, h)
      // Keep both labels legible and separately draggable even one tick apart.
      const mid = clamp((upper + lower) / 2, 25, h - 25)
      this.levels = [
        { side: 'upper', y: upper, labelY: Math.max(12, Math.min(upper, mid - 13)) },
        { side: 'lower', y: lower, labelY: Math.min(h - 12, Math.max(lower, mid + 13)) },
      ]
    }
    const clear = (y: number) => this.levels.every(level => Math.abs(level.labelY - y) >= 23)
    ctx.fillStyle = palette.axis
    for (const { y, label } of this.prices) {
      if (clear(y) && Math.abs(y - crossY) >= 22) ctx.fillText(label, right, y, width - w - 6)
    }
    const labels: { x: number, width: number, text: string, color: string }[] = []
    const label = (px: number, text: string, color: string) => {
      const width = Math.ceil(ctx.measureText(text).width) + 12
      const x = clamp(px, width / 2, w - width / 2)
      if (width > w || labels.some(l => Math.abs(l.x - x) < (width + l.width) / 2 + 3)) return false
      labels.push({ x, width, text, color })
      return true
    }
    if (visible(cursor)) {
      const time = utc.clock(active)
      if (!cell || pointer || !label(cursor, 'Entry ' + time, palette.accent)) label(cursor, time, palette.accent)
    }
    if (evidence !== null && visible(x(evidence)) && evidence !== active) {
      const time = utc.clock(evidence)
      if (!label(x(evidence), 'Evidence ' + time, tone)) label(x(evidence), time, tone)
    }
    for (const tick of this.times) {
      if (labels.every(l => Math.abs(tick.x - l.x) >= l.width / 2 + 23)) ctx.fillText(tick.label, tick.x, h + 13)
    }
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, w, h)
    ctx.clip()
    const pitch = Math.max(4, minute * w / view.spanMs)
    const mark = (time: number, color: string, top: boolean) => {
      const px = x(time)
      if (!visible(px)) return
      ctx.fillStyle = color + '20'
      ctx.fillRect(px - pitch / 2, 0, pitch, h)
      ctx.fillStyle = color
      ctx.fillRect(px - pitch / 2, top ? 0 : h - 2, pitch, 2)
      ctx.beginPath()
      ctx.moveTo(px - 6, top ? 0 : h)
      ctx.lineTo(px + 6, top ? 0 : h)
      ctx.lineTo(px, top ? 8 : h - 8)
      ctx.fill()
    }
    if (cell) mark(cell.startMs, palette.accent, false)
    if (evidence !== null) mark(evidence, tone, true)
    if (visible(cursor) && (pointer || !cell)) {
      line(ctx, cursor, 0, cursor, h, palette.axis, [4, 3])
      if (pointer) line(ctx, 0, pointer.y, w, pointer.y, palette.axis, [4, 3])
    }
    ctx.restore()
    ctx.font = bold
    for (const l of labels) badge(ctx, l.text, l.x, h + 12, l.color, 'white', l.width, 20)
    if (pointer && scale && clear(crossY) && Number.isFinite(crossY)) {
      const value = Math.round(yPrice(pointer.y, scale, h) / tick) * tick
      badge(ctx, price(value, tick), right, crossY, palette.ink, 'white', width - w - 6, 21)
    }
    for (const { y, labelY, side } of this.levels) {
      ctx.lineWidth = 3.5
      line(ctx, 0, y, w, y, '#ffffffae')
      ctx.lineWidth = 1.7
      line(ctx, 0, y, w, y, tones[side], [7, 3])
      line(ctx, w, y, w + 6, labelY, tones[side])
      ctx.lineWidth = 1
      badge(ctx, price(result![side], tick), right + 2, labelY, tones[side], 'white', width - w - 8, 23)
    }
    const [upper, lower] = this.levels
    for (const [key, value] of Object.entries({
      plotWidth: w, leftMs: view.leftMs, spanMs: view.spanMs, entryMs: cell?.startMs, evidenceMs: evidence,
      upperY: upper?.y, lowerY: lower?.y, upperLabelY: upper?.labelY, lowerLabelY: lower?.labelY,
    })) {
      const next = String(value ?? '')
      if (this.canvas.dataset[key] !== next) this.canvas.dataset[key] = next
    }
  }
}
