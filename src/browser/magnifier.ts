import type { Bar, ChartState, MagnifiedCandle, MagnifiedMinute, MagnifiedSecond } from '../core/index.js'
import { clamp } from './canvas.js'
import { button, el, pressed, price, setText } from './format.js'
import { drawMagnifier } from './magnifier-plot.js'
import { ChartTime } from './time.js'

const minute = 60_000
const interval = 15 * minute
const utc = new ChartTime()
const gap = { missing: 'Missing minute', empty: 'Verified empty', expired: 'Expired minute' }

function prices(bar: Bar | null, tick: number, partialStart = false): string[] {
  if (!bar) return ['No prices']
  return (['open', 'high', 'low', 'close'] as const).map(key =>
    key === 'open' && partialStart ? 'O –' : key[0].toUpperCase() + ' ' + price(bar[key], tick))
}

function coverage(cell: MagnifiedMinute, slot: MagnifiedSecond | null, quotes: boolean, tick: number): string {
  const { kind, seconds, source } = cell
  if (kind === 'missing' || kind === 'empty' || kind === 'expired') return gap[kind]
  const observed = quotes ? 'Received quotes' : 'Observations'
  const details = slot ? [
    'missing' in slot ? 'Unobserved second' : 'empty' in slot ? 'Verified empty'
      : 'pending' in slot ? 'Pending second' : 'expired' in slot ? 'Expired second' : observed,
    source === 'history' && (cell.stale ? 'Minute uses stale history' : 'Minute uses history'),
  ] : [
    cell.high && 'Candle high', cell.low && 'Candle low',
    source === 'history' ? 'Minute history' : observed, cell.stale && 'Stale history',
    kind === 'partial' && (cell.partialStart ? 'Partial start' : 'Partial'),
    cell.partialStart && cell.bar ? 'First quote ' + price(cell.bar.open, tick) : cell.provisionalOpen && 'Provisional open',
    cell.provisionalClose && 'Provisional close',
  ]
  if (seconds) {
    details.push(seconds.priced + '/60 seconds recorded')
    if (seconds.missing) details.push(seconds.missing + ' missing')
    if (seconds.empty) details.push(seconds.empty + ' verified empty')
    if (seconds.pending) details.push(seconds.pending + ' pending')
    if (seconds.expired) details.push(seconds.expired + ' expired')
  }
  if (quotes && (source === 'live' || seconds)) details.push('Unverified quotes')
  return details.filter(Boolean).join(' · ')
}

function breakoutLine({ level }: MagnifiedCandle, tick: number): string {
  if (!level) return ''
  const { direction, reached, closedBeyond, unknownReach, unknownClose } = level
  const beyond = direction === 'up' ? 'above' : 'below'
  return ['Full 15m', price(level.price, tick), reached + ' reached', closedBeyond + ' closed ' + beyond,
    unknownReach && unknownReach + (unknownReach === 1 ? ' unknown reach' : ' unknown reaches'),
    unknownClose && unknownClose + (unknownClose === 1 ? ' unknown close' : ' unknown closes')]
    .filter(Boolean).join(' · ')
}

/** Transient, independent inspection. Neither scrubbing nor opening a
 * different candle writes to the pin, ordinary selection or viewport. */
export class Magnifier {
  private readonly panel: HTMLElement
  private readonly bounds: HTMLElement
  private readonly summary: HTMLElement
  private readonly previous: HTMLButtonElement
  private readonly next: HTMLButtonElement
  private readonly canvas: HTMLCanvasElement
  private readonly breakout: HTMLElement
  private readonly time: HTMLElement
  private readonly seconds: HTMLButtonElement
  private readonly prices: HTMLElement[]
  private readonly coverage: HTMLElement
  private parent: MagnifiedCandle | null = null
  private index = 0
  private second: number | null = null
  private pointer: { id: number, origin: MagnifiedCandle } | null = null
  private pinnedTarget: number | null = null
  private target: number | null = null
  private restore: HTMLElement
  private focusOnOpen = false
  private dockRight = false
  private layout = ''

  constructor(private root: HTMLElement, private main: HTMLCanvasElement, private trigger: HTMLButtonElement,
    private state: ChartState, private quotes: boolean, signal: AbortSignal, private request: () => void) {
    this.restore = main
    trigger.setAttribute('aria-haspopup', 'dialog')
    trigger.addEventListener('click', () => {
      if (this.target !== null) this.open(this.target, trigger)
    }, { signal })
    const panel = this.panel = el(root, 'section', 'wc-magnifier')
    panel.hidden = true
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-label', 'Candle magnifier')
    const head = el(panel, 'div', 'wc-magnifier-head')
    const title = el(head, 'div')
    this.bounds = el(title, 'strong', 'wc-magnifier-bounds')
    this.summary = el(title, 'div', 'wc-magnifier-summary')
    this.previous = button(head, 'previous-candle', '', 'Previous 15m candle')
    this.next = button(head, 'next-candle', '', 'Next 15m candle')
    this.previous.addEventListener('click', () => this.adjacent(-1), { signal })
    this.next.addEventListener('click', () => this.adjacent(1), { signal })
    button(head, 'close-magnifier', '×', 'Close magnifier').addEventListener('click', () => this.close(), { signal })
    const canvas = this.canvas = el(panel, 'canvas', 'wc-magnifier-plot')
    canvas.tabIndex = 0
    canvas.setAttribute('role', 'slider')
    canvas.setAttribute('aria-valuemin', '1')
    canvas.addEventListener('keydown', this.key, { signal })
    canvas.addEventListener('pointerdown', this.down, { signal })
    canvas.addEventListener('pointermove', this.move, { signal })
    canvas.addEventListener('pointerup', this.release, { signal })
    canvas.addEventListener('pointercancel', this.release, { signal })
    canvas.addEventListener('lostpointercapture', this.release, { signal })
    canvas.addEventListener('contextmenu', event => event.preventDefault(), { signal })
    this.breakout = el(panel, 'div', 'wc-magnifier-breakout')
    const reading = el(panel, 'div', 'wc-magnifier-reading')
    this.time = el(reading, 'strong', 'wc-magnifier-time')
    this.seconds = button(reading, 'magnifier-seconds', 'Recorded seconds')
    this.seconds.addEventListener('click', () => {
      this.second = this.second === null ? 0 : null
      this.canvas.focus({ preventScroll: true })
      this.request()
    }, { signal })
    const fields = el(panel, 'div', 'wc-magnifier-prices')
    this.prices = Array.from({ length: 4 }, () => el(fields, 'span'))
    this.coverage = el(panel, 'div', 'wc-magnifier-coverage')
    root.addEventListener('keydown', event => {
      if (this.parent && event.key === 'Escape' && !event.defaultPrevented &&
        !(event.target as HTMLElement).matches('input, select')) {
        event.preventDefault()
        this.close()
      }
    }, { signal })
  }

  get enabled(): boolean {
    return this.state.timeframeMs === interval && !!this.state.series && minute % this.state.series.baseMs === 0
  }

  /** A click while pinned cannot replace the selection. Offer this UTC
   * interval explicitly alongside the pinned inspector instead. */
  offerPinned(start: number): boolean {
    this.pinnedTarget = this.enabled && this.closed(start) && this.state.magnifyAt(start) ? start : null
    this.request()
    return this.pinnedTarget !== null
  }

  open(start: number, origin: HTMLElement = this.main): boolean {
    if (!this.enabled || !this.closed(start) || !this.seek(start, 0)) return false
    this.restore = origin
    const { leftMs, spanMs } = this.state.viewport
    this.dockRight = start + interval / 2 < leftMs + spanMs / 2
    this.focusOnOpen = true
    return true
  }

  close(restoreFocus = true): void {
    if (!this.parent) return
    this.release()
    this.parent = null
    this.panel.hidden = true
    this.canvas.width = this.canvas.height = 0
    const target = this.restore.closest('[hidden]') ? this.main : this.restore
    if (restoreFocus) target.focus({ preventScroll: true })
  }

  dispose(): void {
    this.pinnedTarget = this.target = null
    this.trigger.hidden = true
    this.restore = this.main
    this.close(false)
  }

  private closed(start: number): boolean {
    // A preview can be forming inside a gap in otherwise closed history.
    // Always inspect the 15m projection, even after a timeframe switch.
    const bucket = this.state.bucket(start, interval)
    return !!bucket && bucket.state !== 'forming'
  }

  private seek(start: number, index: number): boolean {
    const parent = start === this.parent?.startMs ? this.parent
      : this.closed(start) && this.state.magnifyAt(start)
    if (!parent) return false
    this.parent = parent
    this.index = index
    this.second = null
    this.request()
    return true
  }

  /** A long press retains capture on the main chart. Map the finger there
   * to its actual UTC minute without using the precision of a 15m price. */
  scrub(time: number): void {
    if (!this.parent) return
    const start = Math.floor(time / interval) * interval
    this.seek(start, Math.floor((time - start) / minute))
  }

  private adjacent(delta: number): void {
    if (!this.parent) return
    const start = delta < 0 ? this.parent.previousMs : this.parent.nextMs
    if (start !== null && this.seek(start, this.index)) this.canvas.focus({ preventScroll: true })
  }

  private step(index: number, origin = this.parent): void {
    if (!origin) return
    if (this.second !== null) {
      this.second = clamp(index, 0, 59)
      this.request()
    } else if (index < 0 && origin.previousMs !== null) {
      this.seek(origin.previousMs, Math.max(0, 15 + index))
    } else if (index >= 15 && origin.nextMs !== null) {
      this.seek(origin.nextMs, Math.min(14, index - 15))
    } else this.seek(origin.startMs, clamp(index, 0, 14))
  }

  private key = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const index = this.second ?? this.index
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowDown': this.step(index - 1); break
      case 'ArrowRight':
      case 'ArrowUp': this.step(index + 1); break
      case 'Home': this.step(0); break
      case 'End': this.step(this.second === null ? 14 : 59); break
      case 'PageUp': this.adjacent(-1); break
      case 'PageDown': this.adjacent(1); break
      default: return
    }
    event.preventDefault()
  }

  private down = (event: PointerEvent) => {
    if (!this.parent || event.button !== 0 || this.pointer) return
    this.canvas.focus({ preventScroll: true })
    this.pointer = { id: event.pointerId, origin: this.parent }
    try { this.canvas.setPointerCapture(event.pointerId) } catch { /* Already inactive. */ }
    this.move(event)
  }

  private move = (event: PointerEvent) => {
    if (this.pointer ? event.pointerId !== this.pointer.id : event.pointerType !== 'mouse') return
    const { left, width } = this.canvas.getBoundingClientRect()
    if (!width) return
    const count = this.second === null ? 15 : 60
    const index = Math.floor((event.clientX - left) * count / width)
    this.step(this.pointer ? index : clamp(index, 0, count - 1), this.pointer?.origin)
  }

  private release = (event?: PointerEvent) => {
    if (!this.pointer || (event && event.pointerId !== this.pointer.id)) return
    const { id } = this.pointer
    this.pointer = null
    if (this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id)
  }

  private position(): void {
    const box = this.root.getBoundingClientRect()
    const main = this.main.getBoundingClientRect()
    const height = this.root.ownerDocument.defaultView!.innerHeight
    // Reserve the pointer's coordinate system while the current coverage
    // label wraps or the recorded-seconds action appears.
    const layout = [height, main.width, main.height, main.top - box.top].join(',')
    if (!this.focusOnOpen && this.layout === layout) return
    this.layout = layout
    this.panel.style.maxHeight = ''
    const panel = this.panel.getBoundingClientRect()
    // The inspector may already be well below the plot on a scrolled phone.
    // Keep the overlay in the visible part of the chart without scrolling it.
    const top = main.width < panel.width * 1.5 ? main.bottom - 12 : main.top + 10
    const min = Math.max(8, box.top + 6)
    const max = height - 8 - panel.height
    const left = this.dockRight ? main.right - panel.width - 8 : main.left + 8
    this.panel.style.left = Math.max(0, left - box.left) + 'px'
    const y = Math.max(min, Math.min(top, max))
    this.panel.style.top = y - box.top + 'px'
    this.panel.style.maxHeight = height - y - 8 + 'px'
  }

  render(dpr: number): void {
    const candle = this.state.candle
    if (this.pinnedTarget !== null && (!this.enabled || !this.state.detail?.seen || !this.closed(this.pinnedTarget))) {
      this.pinnedTarget = null
    }
    const selected = candle && !candle.forming && candle.endMs - candle.startMs === interval ? candle.startMs : null
    this.target = this.enabled ? this.pinnedTarget ?? selected : null
    if (this.target !== null && !this.closed(this.target)) this.target = null
    this.trigger.hidden = this.target === null
    if (this.target !== null) setText(this.trigger, 'Magnify · ' + utc.clock(this.target) + ' UTC')
    if (!this.parent) return
    const focused = this.panel.ownerDocument.activeElement
    const parent = this.state.magnifyAt(this.parent.startMs)
    if (!parent) return this.close(this.panel.contains(focused))
    if (parent.previousMs !== null && !this.closed(parent.previousMs)) parent.previousMs = null
    if (parent.nextMs !== null && !this.closed(parent.nextMs)) parent.nextMs = null
    this.parent = parent
    this.panel.hidden = false
    const { startMs, endMs, minutes } = parent
    const cell = minutes[this.index]
    const slots = this.second === null ? null : this.state.recordedSecondsAt(cell.startMs)
    if (!slots) this.second = null
    const slot = slots && slots[this.second!]
    const tick = this.state.series!.tickSize
    const time = utc.clock(slot?.startMs ?? cell.startMs, !!slot) + ' UTC'
    const values = prices(slot ? 'open' in slot ? slot : null : cell.bar, tick, !slot && cell.partialStart)
    const status = coverage(cell, slot, this.quotes, tick)
    const resolution = slot ? '60 × 1s' : '15 × 1m'
    setText(this.bounds, utc.clock(startMs) + '–' + utc.clock(endMs) + ' UTC')
    setText(this.summary, utc.date(startMs) + ' · ' + resolution)
    this.previous.disabled = parent.previousMs === null
    this.next.disabled = parent.nextMs === null
    setText(this.breakout, breakoutLine(parent, tick))
    setText(this.time, time)
    this.prices.forEach((field, i) => setText(field, values[i] ?? ''))
    setText(this.coverage, status)
    this.seconds.hidden = !cell.seconds
    pressed(this.seconds, !!slot)
    setText(this.seconds, slot ? 'Back to minutes' : 'Recorded seconds')
    const active = this.second ?? this.index
    this.canvas.setAttribute('aria-label', slot ? 'Recorded second' : 'Minute in 15m candle')
    this.canvas.setAttribute('aria-valuemax', String(slots?.length ?? minutes.length))
    this.canvas.setAttribute('aria-valuenow', String(active + 1))
    this.canvas.setAttribute('aria-valuetext', [utc.date(startMs), time, ...values, status].join(', '))
    this.canvas.setAttribute('aria-description', 'Arrow keys step through prices. Page Up and Page Down change the 15m candle.')
    this.position()
    drawMagnifier(this.canvas, dpr, utc, tick, parent, slots, active)
    if (this.focusOnOpen || (focused && this.panel.contains(focused) && focused.matches('button:disabled, button[hidden]'))) {
      this.focusOnOpen = false
      this.canvas.focus({ preventScroll: true })
    }
  }
}
