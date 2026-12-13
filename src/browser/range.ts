import type { ChartState, PricePoint, RangeGap, RangeSummary } from '../core/index.js'
import { BreakoutPanel } from './breakout-panel.js'
import { button, coverageNotes, duration, el, pressed, price, setText, volumeText } from './format.js'
import type { Gestures } from './gestures.js'
import type { ChartTime } from './time.js'

const percent = (ratio: number | null) => ratio === null ? 'Unavailable' :
  (ratio < 0 ? '−' : ratio > 0 ? '+' : '') + (100 * Math.abs(ratio)).toFixed(2) + '%'
const gapName = {
  missing: 'Missing', partial: 'Partial', expired: 'Expired', forming: 'Forming', empty: 'Verified empty',
}
type Location = { timeMs: number, price?: number, close?: boolean }
let rangePanelId = 0

/** Keep the panel mounted. A stream update can change a value while the user
 * has a navigation button focused or is choosing a replacement interval. */
export class RangePanel {
  private readonly mode: HTMLButtonElement
  private readonly preview: HTMLElement
  private readonly guide: HTMLElement
  private readonly summary: HTMLElement
  private readonly time: HTMLElement
  private readonly result: HTMLElement
  private readonly decline: HTMLElement
  private readonly drawdownLabel: HTMLElement
  private readonly endpoints: HTMLElement
  private readonly peak: HTMLButtonElement
  private readonly trough: HTMLButtonElement
  private readonly recovery: HTMLButtonElement
  private readonly coverage: HTMLElement
  private readonly notes: HTMLElement
  private readonly more: HTMLButtonElement
  private readonly details: HTMLElement
  private readonly high: HTMLButtonElement
  private readonly low: HTMLButtonElement
  private readonly volume: HTMLElement
  private readonly sources: HTMLElement
  private readonly gaps: HTMLElement
  private readonly breakout: BreakoutPanel
  private current: RangeSummary | null = null
  private zone!: ChartTime
  private frontierDay?: number
  private readonly locations = new Map<HTMLButtonElement, Location>()
  private selected?: HTMLButtonElement

  constructor(stage: HTMLElement, toolbar: HTMLElement, private state: ChartState, private gestures: Gestures,
    signal: AbortSignal, clear: () => void, private announce: (message: string) => void,
    private readonly explorer: HTMLElement) {
    const mode = this.mode = button(toolbar, 'range', 'Range')
    mode.title = 'Choose two minute boundaries on the chart'
    mode.addEventListener('click', () => {
      this.resetLocation()
      this.announce('')
      if (state.receiptTime && !gestures.rangeMode) state.setTimeframe(60_000)
      gestures.setRangeMode(!gestures.rangeMode)
    }, { signal })
    this.preview = el(toolbar, 'div', 'wc-range-preview')
    this.preview.hidden = true
    const rail = el(stage, 'aside', 'wc-range-panel')
    rail.setAttribute('aria-label', 'Range measurement')
    const guide = this.guide = el(rail, 'div', 'wc-range-guide')
    el(guide, 'strong', '', 'Measure a move')
    el(guide, 'p', '', 'Choose Range and mark two times on the chart. Your window stays fixed as you switch timeframes.')
    const keys = el(guide, 'div', 'wc-range-keys')
    for (const [key, label] of [['← →', 'Step one minute'], ['Enter', 'Set boundary'], ['Esc', 'Cancel selection']]) {
      el(keys, 'kbd', '', key)
      el(keys, 'span', '', label)
    }
    const summary = this.summary = el(rail, 'div', 'wc-range-summary')
    summary.hidden = true
    const measurement = el(summary, 'section', 'wc-range-measurement')
    const head = el(measurement, 'div', 'wc-range-head')
    el(head, 'h2', 'wc-range-heading', 'Range')
    button(head, 'clear-range', 'Clear range').addEventListener('click', clear, { signal })
    this.time = el(measurement, 'div', 'wc-range-time')
    const metrics = el(measurement, 'div', 'wc-range-metrics')
    const change = el(metrics, 'div')
    el(change, 'span', '', 'Return')
    this.result = el(change, 'strong', 'wc-return')
    const loss = el(metrics, 'div')
    this.drawdownLabel = el(loss, 'span')
    this.decline = el(loss, 'strong', 'wc-drawdown')
    this.endpoints = el(measurement, 'div', 'wc-endpoints')
    const status = el(measurement, 'div', 'wc-range-status')
    this.coverage = el(status, 'div', 'wc-range-coverage')
    this.more = button(status, 'range-details', 'More details')
    this.notes = el(status, 'div', 'wc-range-notes')
    this.details = el(measurement, 'div', 'wc-range-details')
    this.details.id = 'wc-range-details-' + ++rangePanelId
    this.more.setAttribute('aria-controls', this.details.id)
    this.expand(false)
    this.more.addEventListener('click', () => this.expand(this.details.hidden), { signal })
    const points = el(this.details, 'div', 'wc-range-points')
    this.peak = button(points, 'locate-peak', '')
    this.trough = button(points, 'locate-trough', '')
    this.recovery = button(this.details, 'locate-recovery', '')
    const extremes = el(this.details, 'div', 'wc-range-points')
    this.high = button(extremes, 'locate-high', '')
    this.low = button(extremes, 'locate-low', '')
    this.volume = el(this.details, 'div', 'wc-range-volume')
    this.sources = el(this.details, 'div')
    this.gaps = el(this.details, 'div', 'wc-range-gaps')
    this.breakout = new BreakoutPanel(summary, state, signal)
    summary.addEventListener('click', event => {
      const target = (event.target as HTMLElement).closest('button')
      const point = target && this.locations.get(target)
      if (!target || !point) return
      this.resetLocation()
      this.selected = target
      pressed(target, true)
      if (this.needsMinutes(point)) {
        gestures.reset()
        state.setTimeframe(60_000)
      }
      gestures.locate(point.timeMs, !!point.close)
      this.announce('')
    }, { signal })
  }

  get location(): Location | undefined {
    const point = this.selected && this.locations.get(this.selected)
    return point && !this.needsMinutes(point) ? point : undefined
  }

  // A published extreme has a minute timestamp, even when observations
  // overlap that minute. Never place its price on a particular second.
  private needsMinutes(point: Location): boolean {
    const { timeframeMs, firstMs, displayFrontierMs } = this.state
    if (timeframeMs >= 60_000) return false
    if (this.state.receiptTime) return true
    const t = point.timeMs - (point.close ? 1 : 0)
    if (firstMs === null || displayFrontierMs === null || t < firstMs || t >= displayFrontierMs) return true
    if (this.state.bucket(Math.floor(t / 60_000) * 60_000, 60_000)?.history) return true
    return !!point.close && !this.state.bucket(Math.floor(t / timeframeMs) * timeframeMs)?.bar
  }

  resetLocation(): void {
    if (this.selected) pressed(this.selected, false)
    this.selected = undefined
  }

  private expand(open: boolean): void {
    this.details.hidden = !open
    this.more.setAttribute('aria-expanded', String(open))
    setText(this.more, open ? 'Fewer details' : 'More details')
  }

  private point(control: HTMLButtonElement, name: string, point: PricePoint | null, fine = false): void {
    control.hidden = !point
    if (!point) return
    this.locations.set(control, { ...point, close: !fine })
    const time = this.zone.clock(point.timeMs, fine && point.timeMs % 60_000 !== 0, point.timeMs % 1000 !== 0)
    const value = price(point.price, this.state.series!.tickSize)
    if (!control.firstChild) {
      el(control, 'span')
      el(control, 'strong')
    }
    setText(control.firstElementChild as HTMLElement, name + ' ' + time)
    setText(control.lastElementChild as HTMLElement, value)
    control.title = 'Locate ' + name.toLowerCase() + ' at ' + time + ' ' + this.zone.label
    pressed(control, this.selected === control)
  }

  private showGaps(gaps: RangeGap[]): void {
    const previous = new Map(Array.from(this.gaps.querySelectorAll('button'), node => [node.dataset.key, node]))
    let cursor = this.gaps.firstElementChild
    for (const gap of gaps) {
      const key = gap.kind + gap.startMs
      const target = previous.get(key) ?? button(this.gaps, 'locate-gap', '')
      target.dataset.key = key
      if (target !== cursor) this.gaps.insertBefore(target, cursor)
      cursor = target.nextElementSibling
      previous.delete(key)
      setText(target, gapName[gap.kind] + ' · ' + this.zone.interval(gap.startMs, gap.endMs))
      target.disabled = gap.kind === 'expired'
      if (!target.disabled) this.locations.set(target, { timeMs: gap.startMs })
      pressed(target, this.selected === target)
    }
    for (const target of previous.values()) target.remove()
  }

  private update(summary: RangeSummary): void {
    const { startMs, endMs, coverage, drawdown, open, close, returnRatio } = summary
    const tick = this.state.series!.tickSize
    const value = (n: number | null) => n === null ? '–' : price(n, tick)
    setText(this.time, this.zone.interval(startMs, endMs, this.state.minuteFrontierMs!))
    this.time.title = this.zone.iso(startMs) + ' to ' + this.zone.iso(endMs) + ' (exclusive)'
    setText(this.result, percent(returnRatio))
    setText(this.drawdownLabel, drawdown?.observed ? 'Observed drawdown' : 'Drawdown')
    setText(this.decline, percent(drawdown?.ratio ?? null))
    setText(this.endpoints, value(open) + ' → ' + value(close) + ' · ' + duration(endMs - startMs))
    this.point(this.peak, 'Peak', drawdown?.peak ?? null)
    this.point(this.trough, 'Trough', drawdown?.trough ?? null)
    const recovered = drawdown?.recovery === 'recovered' && drawdown.recoveryMs !== null
    this.recovery.hidden = !drawdown || drawdown.recovery === 'not-needed'
    this.recovery.disabled = !recovered
    if (recovered) {
      this.locations.set(this.recovery, { timeMs: drawdown.recoveryMs!, close: true })
      setText(this.recovery, 'Peak to recovery · ' + duration(drawdown.durationMs!) + ' at ' + this.zone.clock(drawdown.recoveryMs!))
    } else setText(this.recovery, drawdown?.recovery === 'unknown' ? 'Recovery unknown' : 'No recovery in range')
    pressed(this.recovery, this.selected === this.recovery)
    setText(this.coverage, coverage.priced + '/' + coverage.expected + ' minutes with prices')
    setText(this.notes, [coverageNotes(coverage), summary.stale && 'Stale history'].filter(Boolean).join(' · '))
    this.point(this.high, 'Observed high', summary.high, true)
    this.point(this.low, 'Observed low', summary.low, true)
    setText(this.volume, volumeText(summary.volume, coverage.expected))
    setText(this.sources, [coverage.history && coverage.history + 'm history', coverage.live && coverage.live + 'm live',
      'Drawdown uses 1m closes'].filter(Boolean).join(' · '))
    this.showGaps(summary.gaps)
  }

  render(zone: ChartTime): void {
    this.breakout.render(zone)
    const active = this.summary.ownerDocument.activeElement as HTMLElement | null
    const restore = this.summary.contains(active)
    const { rangeMode, previewMs } = this.gestures
    const { range, rangeDraftMs: first, series, minuteFrontierMs } = this.state
    if (!range && this.explorer.contains(active)) this.mode.focus({ preventScroll: true })
    const frontierDay = minuteFrontierMs === null ? undefined : zone.dayNumber(minuteFrontierMs - 1)
    const disabled = !rangeMode && (!series || 60_000 % series.baseMs !== 0 || this.state.firstMs === null
      || this.state.minuteFirstMs === null)
    if (this.mode.disabled !== disabled) this.mode.disabled = disabled
    pressed(this.mode, rangeMode)
    if (this.preview.hidden === rangeMode) this.preview.hidden = !rangeMode
    if (rangeMode) setText(this.preview, (first === null ? 'First' : zone.clock(first) + ' → Second') +
      (previewMs === null ? ' boundary' : ' · ' + zone.clock(previewMs) + ' ' + zone.label) + ' · ← → 1m · Enter to set · Esc to cancel')
    // Both a draft and pointer motion leave the accepted measurement alone.
    if (range === this.current && zone === this.zone && frontierDay === this.frontierDay) {
      if (this.selected && !this.location) this.resetLocation()
      return
    }
    this.locations.clear()
    if (!range || this.current?.startMs !== range.startMs || this.current.endMs !== range.endMs) this.resetLocation()
    this.zone = zone
    this.frontierDay = frontierDay
    this.current = range
    this.summary.hidden = !range
    this.guide.hidden = !!range
    if (range) this.update(range)
    else {
      this.expand(false)
      this.gaps.replaceChildren()
    }
    if (this.selected && !this.location) this.resetLocation()
    const focused = this.summary.ownerDocument.activeElement
    if (restore && (focused === active || focused === this.summary.ownerDocument.body) &&
      (!active?.isConnected || active.closest('[hidden], :disabled'))) {
      ;(range ? this.more : this.mode).focus({ preventScroll: true })
    }
  }
}
