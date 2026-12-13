import { timeX, xTime, yPrice } from '../core/index.js'
import type { ChartState } from '../core/index.js'
import type { LineHit } from './breakout-line.js'
import type { Magnifier } from './magnifier.js'
import type { Plot, PointerMark } from './plot.js'
import { clamp } from './canvas.js'

type Point = { x: number, y: number }
const minute = 60_000

/** Keep transient input local to this canvas. All domain changes go through the portable viewport. */
export class Gestures {
  mark: PointerMark | null = null
  rangeMode = false
  private points = new Map<number, Point>()
  private mode: 'pending' | 'drag' | 'pinch' | 'hold' | 'level' | 'magnify' = 'pending'
  private line: LineHit | null = null
  private start: Point = { x: 0, y: 0 }
  private longPress?: number
  private wheeling?: number
  private readonly win: Window
  private readonly canvas: HTMLCanvasElement

  constructor(private plot: Plot, private state: ChartState, private magnifier: Magnifier, signal: AbortSignal,
    private repaint: () => void, private select: (start: number) => void,
    private announce: (message: string) => void) {
    const canvas = this.canvas = plot.canvas
    this.win = canvas.ownerDocument.defaultView!
    canvas.addEventListener('pointerdown', this.down, { signal })
    canvas.addEventListener('pointermove', this.move, { signal })
    canvas.addEventListener('pointerup', this.up, { signal })
    canvas.addEventListener('pointercancel', this.cancel, { signal })
    canvas.addEventListener('lostpointercapture', this.cancel, { signal })
    canvas.addEventListener('pointerleave', e => {
      if (!this.points.size) this.canvas.classList.remove('wc-level-drag')
      if (!this.points.size && e.pointerType !== 'touch') this.clearMark()
    }, { signal })
    canvas.addEventListener('contextmenu', e => e.preventDefault(), { signal })
    canvas.addEventListener('wheel', this.wheel, { passive: false, signal })
    canvas.addEventListener('keydown', this.key, { signal })
    canvas.addEventListener('blur', () => {
      if (this.mark && 'timeMs' in this.mark) this.clearMark()
    }, { signal })
    this.win.addEventListener('blur', () => this.reset(), { signal })
  }

  get active(): boolean { return this.points.size > 0 || this.wheeling !== undefined }

  // The preview and commit invert the very same time scale. A 15m candle
  // has fifteen selectable minutes, including when a pointer is held down.
  private boundary(time: number): number {
    return clamp(Math.round(time / minute) * minute,
      Math.floor(this.state.firstMs! / minute) * minute,
      Math.ceil(this.state.displayFrontierMs! / minute) * minute)
  }

  get previewMs(): number | null {
    if (!this.rangeMode || !this.mark || !this.plot.plotWidth || this.state.firstMs === null) return null
    return this.boundary('timeMs' in this.mark ? this.mark.timeMs
      : xTime(this.mark.x, this.state.viewport, this.plot.plotWidth))
  }

  setRangeMode(enabled: boolean): void {
    if (this.line) this.reset()
    this.canvas.classList.remove('wc-level-drag')
    this.rangeMode = enabled
    this.state.setRangeDraft(null)
    this.clearMark()
    if (enabled) {
      const { leftMs, spanMs } = this.state.viewport
      this.mark = { timeMs: this.boundary(leftMs + spanMs / 2) }
      this.canvas.focus({ preventScroll: true })
    }
    this.repaint()
  }

  locate(ms: number, close: boolean): void {
    this.setRangeMode(false)
    this.state.locate(ms)
    // A 10:15 close belongs to the preceding bar, even on a 15m chart.
    const tf = this.state.timeframeMs
    const timeMs = Math.floor((ms - (close ? 1 : 0)) / tf) * tf
    this.mark = { timeMs, located: true }
    if (!this.state.detail?.seen && this.state.bucket(timeMs)) this.state.selectCandle(timeMs)
    this.canvas.focus()
  }

  private choose(time: number): void {
    if (!this.rangeMode) return this.select(time)
    const first = this.state.rangeDraftMs
    this.mark = { timeMs: time }
    try {
      if (first === null) this.state.setRangeDraft(time)
      else {
        this.state.setRange(first, time)
        this.setRangeMode(false)
      }
      this.announce('')
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      this.announce(error.message)
    }
  }

  private point(event: MouseEvent): Point {
    const rect = this.canvas.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  private inside({ x, y }: Point): boolean {
    return this.state.displayFrontierMs !== null &&
      x >= 0 && x < this.plot.plotWidth && y >= 0 && y < this.plot.plotHeight
  }

  private bucketTime(x: number): number {
    const duration = this.state.timeframeMs
    return Math.floor(xTime(x, this.state.viewport, this.plot.plotWidth) / duration) * duration
  }

  private hitLine(p: Point, touch: boolean): LineHit | null {
    if (this.rangeMode || !this.state.breakout) return null
    return this.plot.breakoutLine.hit(p.x, p.y, touch)
  }

  private dragLevel(p: Point): void {
    const { priceScale, plotHeight } = this.plot
    if (!this.line || !priceScale || !plotHeight) return
    this.state.dragBreakout(yPrice(p.y - this.line.offset, priceScale, plotHeight), priceScale)
  }

  private down = (event: PointerEvent) => {
    const p = this.point(event)
    if (!this.inside(p) || event.button !== 0 || this.points.size >= 2) return
    this.points.set(event.pointerId, p)
    try { this.canvas.setPointerCapture(event.pointerId) } catch { /* Pointer may already be inactive. */ }
    this.start = p
    this.stopPress()
    if (this.points.size === 2) {
      this.line = null
      this.canvas.classList.remove('wc-level-drag')
      this.mode = 'pinch'
      this.clearMark()
      return
    }
    this.mode = 'pending'
    this.line = this.hitLine(p, event.pointerType !== 'mouse')
    this.canvas.classList.toggle('wc-level-drag', !!this.line)
    if (this.line) {
      this.clearMark()
      return
    }
    const touch = event.pointerType === 'touch' || event.pointerType === 'pen'
    if (this.rangeMode || !touch) {
      this.mark = p
      this.repaint()
    }
    if (touch || (!this.rangeMode && this.state.canMagnify)) {
      this.longPress = this.win.setTimeout(() => {
        if (!this.rangeMode && this.state.canMagnify && this.magnifier.open(this.bucketTime(this.start.x))) {
          this.mode = 'magnify'
          this.clearMark()
        } else if (touch) {
          this.mode = 'hold'
          this.mark = this.start
          this.repaint()
        }
      }, 420)
    }
  }

  private move = (event: PointerEvent) => {
    const p = this.point(event)
    const last = this.points.get(event.pointerId)
    if (!last) {
      if (this.points.size || event.pointerType === 'touch') return
      const inside = this.inside(p)
      const line = inside && this.hitLine(p, false)
      this.canvas.classList.toggle('wc-level-drag', !!line)
      if (!inside || line) { this.clearMark(); return }
      this.mark = p
      this.repaint()
      return
    }
    const w = this.plot.plotWidth
    if (!w) return
    this.points.set(event.pointerId, p)
    if (this.mode === 'pinch') {
      const other = [...this.points].find(([id]) => id !== event.pointerId)?.[1]
      if (!other) return
      const oldDistance = Math.hypot(other.x - last.x, other.y - last.y)
      const distance = Math.hypot(other.x - p.x, other.y - p.y)
      if (Math.min(oldDistance, distance) < 2) return
      this.state.zoom((other.x + last.x) / 2, (other.x + p.x) / 2, oldDistance / distance, w)
    } else if (this.mode === 'level') {
      this.dragLevel(p)
    } else if (this.mode === 'magnify') {
      if (this.inside(p)) this.magnifier.scrub(xTime(p.x, this.state.viewport, w))
    } else if (this.mode === 'hold') {
      this.mark = p
      this.repaint()
    } else {
      const pending = this.mode === 'pending'
      if (pending && Math.hypot(p.x - this.start.x, p.y - this.start.y) < 4) return
      this.stopPress()
      // Keep horizontal pan and two-finger zoom available on the line.
      if (pending && this.line && Math.abs(p.y - this.start.y) >= Math.abs(p.x - this.start.x)) {
        this.mode = 'level'
        this.dragLevel(p)
        return
      }
      this.line = null
      this.canvas.classList.remove('wc-level-drag')
      this.mode = 'drag'
      this.mark = null
      this.canvas.classList.add('wc-dragging')
      this.state.pan(p.x - (pending ? this.start.x : last.x), w)
    }
  }

  private up = (event: PointerEvent) => {
    const p = this.point(event)
    const tap = (this.mode === 'pending' || (this.rangeMode && this.mode === 'hold')) &&
      this.points.has(event.pointerId) && this.inside(p)
    if (this.mode === 'level' && this.points.has(event.pointerId)) this.dragLevel(p)
    if (tap && this.line && this.line.startMs !== null) {
      this.state.selectBreakout(this.line.startMs)
    } else if (tap) {
      this.mark = p
      this.choose(this.previewMs ?? this.bucketTime(p.x))
    }
    this.cancel(event)
  }

  private cancel = (event: PointerEvent) => {
    if (!this.points.delete(event.pointerId)) return
    this.stopPress()
    this.release(event.pointerId)
    this.line = null
    this.canvas.classList.remove('wc-level-drag')
    if (this.points.size) this.mode = 'drag'
    else {
      this.mode = 'pending'
      this.canvas.classList.remove('wc-dragging')
    }
    if (event.type === 'pointercancel') this.mark = null
    this.repaint()
  }

  private wheel = (event: WheelEvent) => {
    const p = this.point(event)
    if (!this.inside(p) || this.points.size) return
    event.preventDefault()
    const w = this.plot.plotWidth
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? w : 1
    this.mark = p
    this.win.clearTimeout(this.wheeling)
    this.wheeling = this.win.setTimeout(() => {
      this.wheeling = undefined
      this.repaint()
    }, 125)
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) this.state.pan(-event.deltaX * unit, w)
    else this.state.zoom(p.x, p.x, Math.exp(clamp(event.deltaY * unit * .002, -1, 1)), w)
  }

  private key = (event: KeyboardEvent) => {
    const state = this.state
    const w = this.plot.plotWidth
    const end = state.displayFrontierMs
    if (!w || this.points.size || event.ctrlKey || event.metaKey || event.altKey) return
    // A draft can outlive a switch to seconds before any observations arrive.
    if (event.key === 'Escape' && this.rangeMode) {
      event.preventDefault()
      this.setRangeMode(false)
      this.announce('')
      return
    }
    if (end === null) return
    const tf = state.timeframeMs
    const view = state.viewport
    const middle = this.bucketTime(w / 2)
    const start = state.detail?.startMs
    const t = this.rangeMode ? this.previewMs ?? this.boundary(view.leftMs + view.spanMs / 2)
      : this.mark ? ('timeMs' in this.mark ? this.mark.timeMs : this.bucketTime(this.mark.x))
      : start !== undefined && start >= view.leftMs && start < view.leftMs + view.spanMs
        ? Math.floor(start / tf) * tf : middle
    const moveTo = (next: number) => {
      this.mark = { timeMs: next }
      const x = timeX(next + (this.rangeMode ? 0 : tf / 2), view, w)
      if (x < 0 || x >= w) state.pan(w / 2 - x, w)
    }
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight': {
        const direction = event.key === 'ArrowRight' ? 1 : -1
        const next = this.rangeMode ? this.boundary(t + direction * minute)
          : clamp(t + direction * tf, Math.floor(state.firstMs! / tf) * tf, Math.floor((end - 1) / tf) * tf)
        moveTo(next)
        if (next === t) state.requestHistory(direction < 0)
        break
      }
      case 'Enter':
      case ' ': this.choose(t); break
      case 'm':
      case 'M':
        if (this.rangeMode || !state.canMagnify) return
        if (!this.magnifier.open(t)) this.announce('Choose a closed ' + tf / minute + 'm candle to magnify.')
        break
      case 'Escape': this.magnifier.close(); this.mark = null; break
      case 'PageUp':
      case 'PageDown': this.mark = null; state.pan((event.key === 'PageUp' ? .7 : -.7) * w, w); break
      case 'Home':
        if (!this.rangeMode) return
        moveTo(this.boundary(Math.floor(state.firstMs! / minute) * minute))
        break
      case 'End':
        if (this.rangeMode) moveTo(this.boundary(Math.ceil(end / minute) * minute))
        else { this.mark = null; state.goLive() }
        break
      case '+':
      case '=':
      case '-': {
        const x = clamp(timeX(t + (this.rangeMode ? 0 : tf / 2), view, w), 0, w)
        state.zoom(x, x, event.key === '-' ? 1.3 : 1 / 1.3, w)
        break
      }
      default: return
    }
    event.preventDefault()
    this.repaint()
  }

  private release(id: number): void {
    if (this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id)
  }

  private stopPress(): void {
    this.win.clearTimeout(this.longPress)
    this.longPress = undefined
  }

  clearMark(): void {
    if (!this.mark) return
    this.mark = null
    this.repaint()
  }

  reset(): void {
    this.stopPress()
    this.win.clearTimeout(this.wheeling)
    this.wheeling = undefined
    for (const id of this.points.keys()) this.release(id)
    this.points.clear()
    this.line = null
    this.mode = 'pending'
    this.canvas.classList.remove('wc-dragging', 'wc-level-drag')
    this.clearMark()
  }
}
