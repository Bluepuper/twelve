import { groupStart, rangeView, revealMinutes, xTime, yPrice } from '../core/index.js'
import type { ChartState, EntryTimingSummary, Range, RangeSummary, Series, Viewport } from '../core/index.js'
import { clamp } from './canvas.js'
import { EntryTimingPanel } from './entry-timing.js'
import { ExplorerPlot, type Point } from './explorer-plot.js'
import { button, el, price, setHidden, setText } from './format.js'
import { ChartTime } from './time.js'

const minute = 60_000
const utc = new ChartTime()
let explorerId = 0

/** A local viewport and inspection cursor over the accepted interval. Only
 * boundary edits go back to ChartState, never navigation or candle selection. */
export class RangeExplorer {
  readonly host: HTMLElement
  readonly canvas: HTMLCanvasElement
  private readonly plot: ExplorerPlot
  private readonly body: HTMLElement
  private readonly interval: HTMLElement
  private readonly toggle: HTMLButtonElement
  private readonly zoomIn: HTMLButtonElement
  private readonly zoomOut: HTMLButtonElement
  private readonly fit: HTMLButtonElement
  private readonly time: HTMLElement
  private readonly ohlc: HTMLElement[]
  private readonly quality: HTMLElement
  private readonly entries: EntryTimingPanel
  private range: RangeSummary | null = null
  private series: Series | null = null
  private timing: EntryTimingSummary | null = null
  private view!: Viewport
  private revision = -1
  private dpr = 0
  private dirty = false
  private resized = false
  private selected?: number
  private pointer: Point | null = null
  private readonly points = new Map<number, Point>()
  private drag?: { side: 'upper' | 'lower', offset: number, scale: Range, value?: number }
  private moved = false

  constructor(column: HTMLElement, private readonly state: ChartState, signal: AbortSignal,
    private readonly request: () => void) {
    const host = this.host = el(column, 'section', 'wc-explorer')
    host.hidden = true
    const head = el(host, 'div', 'wc-explorer-head')
    const id = 'wc-explorer-' + ++explorerId
    el(head, 'h2', 'wc-explorer-heading', 'Range Explorer').id = id
    host.setAttribute('aria-labelledby', id)
    this.interval = el(head, 'div', 'wc-explorer-time')
    this.toggle = button(head, 'toggle-explorer', 'Collapse')
    const body = this.body = el(host, 'div', 'wc-explorer-body')
    body.id = id + '-body'
    this.toggle.setAttribute('aria-controls', body.id)
    this.toggle.addEventListener('click', () => {
      this.expand(body.hidden)
      this.resize()
    }, { signal })
    const tools = el(body, 'div', 'wc-explorer-tools')
    const reading = el(body, 'div', 'wc-explorer-reading')
    reading.id = id + '-reading'
    this.time = el(reading, 'span', 'wc-explorer-minute')
    this.ohlc = ['O', 'H', 'L', 'C'].map(label => el(el(reading, 'span', '', label + ' '), 'b'))
    this.quality = el(reading, 'span', 'wc-explorer-quality')
    const canvas = this.canvas = el(body, 'canvas', 'wc-explorer-plot')
    this.plot = new ExplorerPlot(canvas, state)
    canvas.tabIndex = 0
    canvas.setAttribute('role', 'application')
    canvas.setAttribute('aria-label', 'One-minute candles. Arrows select a minute, plus and minus zoom, Page Up and Page Down pan, Home fits the range. Drag a boundary or use the price inputs.')
    canvas.setAttribute('aria-describedby', reading.id)
    this.entries = new EntryTimingPanel(tools, el(body, 'div', 'wc-entry-host'), state, signal, cell => {
      this.choose(cell.startMs, cell.evidenceMs === null ? undefined : groupStart(cell.evidenceMs, minute))
    })
    const nav = el(tools, 'div', 'wc-explorer-nav')
    this.zoomOut = button(nav, 'explorer-zoom-out', '−', 'Zoom out in range')
    this.zoomIn = button(nav, 'explorer-zoom-in', '+', 'Zoom in on range')
    this.fit = button(nav, 'explorer-fit', 'Fit', 'Fit selected range')
    this.zoomOut.addEventListener('click', () => this.navigate(1.5), { signal })
    this.zoomIn.addEventListener('click', () => this.navigate(1 / 1.5), { signal })
    this.fit.addEventListener('click', () => this.navigate(Infinity), { signal })
    canvas.addEventListener('pointerdown', this.down, { signal })
    canvas.addEventListener('pointermove', this.move, { signal })
    canvas.addEventListener('pointerup', this.up, { signal })
    canvas.addEventListener('pointercancel', this.cancel, { signal })
    canvas.addEventListener('lostpointercapture', this.cancel, { signal })
    canvas.addEventListener('pointerleave', event => {
      if (event.pointerType !== 'touch' && !this.points.size && this.pointer) { this.pointer = null; this.invalidate() }
    }, { signal })
    canvas.addEventListener('wheel', this.wheel, { passive: false, signal })
    canvas.addEventListener('keydown', this.key, { signal })
    canvas.addEventListener('contextmenu', event => event.preventDefault(), { signal })
    canvas.ownerDocument.defaultView!.addEventListener('blur', () => {
      if (this.points.size || this.pointer) { this.release(); this.invalidate() }
    }, { signal })
  }

  private expand(open: boolean): void {
    this.body.hidden = !open
    this.toggle.setAttribute('aria-expanded', String(open))
    setText(this.toggle, open ? 'Collapse' : 'Expand')
    if (!open) this.release()
  }

  invalidate(): void {
    this.dirty = true
    this.request()
  }

  resize(): void {
    this.release()
    this.resized = true
    this.invalidate()
  }

  private timeAt(x: number): number {
    const { startMs, endMs } = this.range!
    const time = this.plot.width ? xTime(x, this.view, this.plot.width) : this.view.leftMs
    return clamp(groupStart(time, minute), startMs, endMs - minute)
  }

  private get active(): number {
    if (this.pointer) return this.timeAt(this.pointer.x)
    return this.entries.selection?.startMs ?? this.selected ?? groupStart(this.view.leftMs + this.view.spanMs / 2, minute)
  }

  private choose(time: number, evidence?: number): void {
    if (!this.range) return
    this.pointer = null
    this.selected = clamp(time, this.range.startMs, this.range.endMs - minute)
    if (this.entries.selection?.startMs !== this.selected) this.entries.selectMinute(this.selected)
    this.view = revealMinutes(this.range, this.view, this.selected, evidence)
    this.invalidate()
  }

  private navigate(factor: number, from = .5, to = from): void {
    if (!this.range || this.drag) return
    this.pointer = null
    this.view = rangeView(this.range, this.view, factor, from, to)
    this.invalidate()
  }

  private point(event: MouseEvent): Point {
    const rect = this.canvas.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  private inside(p: Point): boolean {
    return p.x >= 0 && p.x < this.plot.width && p.y >= 0 && p.y < this.plot.height
  }

  private down = (event: PointerEvent) => {
    if (event.button !== 0 || this.points.size >= 2 || !this.plot.width) return
    const p = this.point(event)
    const hit = this.plot.hit(p, event.pointerType !== 'mouse')
    if (!this.inside(p) && !hit) return
    if (this.drag && this.moved) return
    try { this.canvas.setPointerCapture(event.pointerId) } catch { return }
    this.points.set(event.pointerId, p)
    this.moved = this.points.size > 1
    this.drag = !this.moved && hit && this.plot.scale ?
      { side: hit.side, offset: p.y - hit.y, scale: this.plot.scale } : undefined
    this.canvas.style.cursor = this.drag ? 'ns-resize' : 'grabbing'
    this.pointer = null
    this.invalidate()
  }

  private dragValue(y: number): number {
    const { offset, scale } = this.drag!
    return yPrice(clamp(y - offset, 0, this.plot.height), scale, this.plot.height)
  }

  private move = (event: PointerEvent) => {
    const w = this.plot.width
    if (!w) return
    const p = this.point(event)
    const last = this.points.get(event.pointerId)
    if (!last) {
      if (event.pointerType === 'touch' || this.points.size) return
      const hit = this.plot.hit(p, false)
      this.canvas.style.cursor = hit ? 'ns-resize' : 'crosshair'
      this.pointer = !hit && this.inside(p) ? p : null
      this.invalidate()
      return
    }
    if (!this.moved && Math.hypot(p.x - last.x, p.y - last.y) < 4) return
    this.moved = true
    this.points.set(event.pointerId, p)
    if (this.drag) {
      this.drag.value = this.dragValue(p.y)
      this.invalidate()
    } else if (this.points.size === 2) {
      const other = [...this.points.values()].find(point => point !== p)!
      const a = Math.hypot(other.x - last.x, other.y - last.y)
      const b = Math.hypot(other.x - p.x, other.y - p.y)
      if (Math.min(a, b) >= 2) this.navigate(a / b, (other.x + last.x) / (2 * w), (other.x + p.x) / (2 * w))
    } else this.navigate(1, last.x / w, p.x / w)
  }

  private up = (event: PointerEvent) => {
    if (!this.points.has(event.pointerId)) return
    const p = this.point(event)
    if (!this.moved && this.inside(p)) {
      const view = this.view
      this.choose(this.timeAt(p.x))
      if (view === this.view) this.pointer = p
    } else if (this.drag && this.moved) this.state.dragEntryLevel(this.drag.side, this.dragValue(p.y))
    this.cancel(event)
  }

  private cancel = (event: PointerEvent) => {
    if (!this.points.delete(event.pointerId)) return
    if (this.canvas.hasPointerCapture(event.pointerId)) this.canvas.releasePointerCapture(event.pointerId)
    this.drag = undefined
    this.canvas.style.cursor = this.points.size ? 'grabbing' : 'crosshair'
    this.invalidate()
  }

  private release(): void {
    for (const id of this.points.keys()) {
      if (this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id)
    }
    this.points.clear()
    this.drag = undefined
    this.pointer = null
    this.canvas.style.cursor = 'crosshair'
  }

  private wheel = (event: WheelEvent) => {
    const p = this.point(event)
    if (!this.inside(p) || this.points.size) return
    event.preventDefault()
    const w = this.plot.width
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? w : 1
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) this.navigate(1, event.deltaX * unit / w, 0)
    else this.navigate(Math.exp(clamp(event.deltaY * unit * .002, -1, 1)), p.x / w)
    this.pointer = p
  }

  private key = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey || this.points.size || !this.plot.width) return
    switch (event.key) {
      case 'ArrowLeft': this.choose(this.active - minute); break
      case 'ArrowRight': this.choose(this.active + minute); break
      case 'Enter':
      case ' ': this.choose(this.active); break
      case 'PageUp': this.navigate(1, 0, .7); break
      case 'PageDown': this.navigate(1, .7, 0); break
      case '+':
      case '=': this.navigate(1 / 1.5); break
      case '-': this.navigate(1.5); break
      case 'Home': this.navigate(Infinity); break
      default: return
    }
    event.preventDefault()
  }

  private read(time: number): void {
    const bucket = this.state.acceptedMinute(time)
    const bar = bucket?.bar
    const provisional = !!bar && !this.state.hasMinuteOpen(bucket)
    const tick = this.series!.tickSize
    setText(this.time, utc.dayLabel(time) + ' ' + utc.clock(time) + ' UTC')
    const values = bar ? [bar.open, bar.high, bar.low, bar.close] : []
    for (const [i, node] of this.ohlc.entries()) {
      setText(node, !bar || (!i && provisional) ? '–' : price(values[i], tick))
    }
    const gap = !bar && this.range!.gaps.find(g => g.startMs <= time && time < g.endMs)
    setText(this.quality, !bar ? gap && gap.kind === 'empty' ? 'Verified empty' :
      gap && gap.kind === 'expired' ? 'Expired' : gap && gap.kind === 'forming' ? 'Forming' : 'Missing' :
      provisional ? 'Partial start' : bucket.state === 'forming' ? 'Forming' :
      bucket.stale ? 'Stale history' : bucket.state !== 'complete' ? 'Partial' : bucket.history ? 'History' : 'Observed')
  }

  render(dpr: number): void {
    const { range, series, rangeRevision } = this.state
    const changed = this.series !== series || this.range?.startMs !== range?.startMs || this.range?.endMs !== range?.endMs
    if (!changed && !this.dirty && dpr === this.dpr && this.revision === rangeRevision &&
      this.timing === this.state.entryTiming) return
    const wasEnabled = !!this.timing
    this.range = range
    this.series = series
    this.revision = rangeRevision
    this.dpr = dpr
    if (changed) {
      this.release()
      this.selected = undefined
      setHidden(this.host, !range)
      if (range) {
        this.view = rangeView(range)
        this.expand(true)
        const { startMs, endMs } = range
        const day = utc.dayNumber(startMs) === utc.dayNumber(endMs) ? utc.dayLabel(startMs) + ' ' : ''
        setText(this.interval, '1m · ' + day + utc.interval(startMs, endMs) + ' (end exclusive)')
      } else this.plot.reset()
    }
    if (this.drag?.value !== undefined) {
      this.state.dragEntryLevel(this.drag.side, this.drag.value)
      this.drag.value = undefined
    }
    this.dirty = false
    this.timing = this.state.entryTiming
    if (changed || !this.body.hidden) this.entries.render()
    if (!range || this.body.hidden) return
    if (this.timing && !wasEnabled && this.selected !== undefined) this.entries.selectMinute(this.selected)
    if (!this.timing && this.drag) this.release()
    const fit = this.view.spanMs === range.endMs - range.startMs
    if (this.fit.disabled !== fit) this.zoomOut.disabled = this.fit.disabled = fit
    const closest = this.view.spanMs <= 3 * minute
    if (this.zoomIn.disabled !== closest) this.zoomIn.disabled = closest
    const active = this.active
    this.read(active)
    this.plot.draw(dpr, this.view, active, this.pointer, this.entries.selection, this.drag?.scale ?? null)
    const gutter = this.plot.gutter + 'px'
    if (this.resized || this.body.dataset.fit !== String(fit) ||
      this.body.style.getPropertyValue('--wc-explorer-gutter') !== gutter) {
      this.body.dataset.fit = String(fit)
      this.body.style.setProperty('--wc-explorer-gutter', gutter)
      this.entries.resize()
      this.resized = false
    }
  }

  dispose(): void {
    this.release()
    this.plot.reset()
  }
}
