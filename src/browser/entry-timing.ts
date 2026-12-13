import type { ChartState, EntryTimingCell, EntryTimingSummary, Series } from '../core/index.js'
import { button, duration, el, precision, pressed, price, setText } from './format.js'
import { ChartTime } from './time.js'

const utc = new ChartTime()
let panelId = 0

const outcomes = {
  upper: 'Upper first', lower: 'Lower first', neither: 'Neither', ineligible: 'Ineligible', unknown: 'Unknown',
}
const reasons: Record<Exclude<EntryTimingCell['reason'], 'touch' | 'outside'>, string> = {
  'no-touch': 'Neither boundary was touched before the cutoff.',
  'missing-open': 'The opening price is missing.',
  'provisional-open': 'The opening price is provisional.',
  gap: 'A gap prevents proving which boundary came first.',
  'same-slot': 'Both boundaries were reached in the same interval. The order is unknown.',
  forming: 'A minute that could change the result is still forming.',
  expired: 'Evidence needed to determine the result has expired.',
}

function timestamp(time: number, fine = false): string {
  return utc.dayLabel(time) + ' ' + utc.clock(time, fine || time % 60_000 !== 0, time % 1000 !== 0) + ' UTC'
}

const priceText = (value: number, tick: number) => precision(tick) <= 100 ? price(value, tick) : String(value)

export class EntryTimingPanel {
  private readonly toggle: HTMLButtonElement
  private readonly controls: HTMLElement
  private readonly upper: HTMLInputElement
  private readonly lower: HTMLInputElement
  private readonly error: HTMLElement
  private readonly cutoff: HTMLElement
  private readonly appliedLower: HTMLElement
  private readonly appliedUpper: HTMLElement
  private readonly legend: HTMLElement
  private readonly strip: HTMLElement
  private readonly overflow: HTMLElement
  private readonly reading: HTMLElement
  private readonly selectedTime: HTMLElement
  private readonly selectedOutcome: HTMLElement
  private readonly reason: HTMLElement
  private readonly evidence: HTMLElement
  private readonly previous: HTMLButtonElement
  private readonly next: HTMLButtonElement
  private readonly cells: HTMLButtonElement[] = []
  private series: Series | null = null
  private current: EntryTimingSummary | null = null
  private pending = false
  private selected = -1

  constructor(tools: HTMLElement, private readonly host: HTMLElement, private readonly state: ChartState,
    signal: AbortSignal, private readonly onPick: (cell: EntryTimingCell) => void) {
    const panel = el(tools, 'section', 'wc-entry-panel')
    const head = el(panel, 'div', 'wc-entry-head')
    const heading = el(head, 'h2', 'wc-entry-heading')
    const switchLabel = el(heading, 'label', '', 'Entry timing')
    const id = 'wc-entry-controls-' + ++panelId
    this.toggle = button(head, 'entry-timing', '')
    this.toggle.id = id + '-switch'
    this.toggle.setAttribute('role', 'switch')
    this.toggle.setAttribute('aria-checked', 'false')
    this.toggle.setAttribute('aria-controls', id + ' ' + id + '-results')
    el(this.toggle, 'span', 'wc-breakout-switch').setAttribute('aria-hidden', 'true')
    switchLabel.htmlFor = this.toggle.id
    this.toggle.addEventListener('click', () => this.toggleAnalysis(), { signal })

    this.controls = el(panel, 'div', 'wc-entry-controls')
    this.controls.id = id
    this.controls.hidden = true
    const inputs = el(this.controls, 'div', 'wc-entry-config')
    const field = (name: string, cls: string) => {
      const label = el(inputs, 'label', 'wc-entry-price')
      el(label, 'span', '', name)
      const input = el(label, 'input', cls)
      input.type = 'number'
      input.inputMode = 'decimal'
      input.setAttribute('aria-describedby', id + '-error')
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault()
          this.commit()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          this.showPrices(this.state.entryTiming)
        }
      }, { signal })
      return input
    }
    this.lower = field('Lower price', 'wc-entry-lower')
    this.upper = field('Upper price', 'wc-entry-upper')
    button(inputs, 'apply-entry-timing', 'Apply').addEventListener('click', () => this.commit(), { signal })
    this.error = el(this.controls, 'div', 'wc-entry-error')
    this.error.id = id + '-error'
    this.error.setAttribute('role', 'status')

    host.id = id + '-results'
    host.hidden = true
    host.setAttribute('role', 'region')
    host.setAttribute('aria-label', 'Entry timing results')
    const top = el(host, 'div', 'wc-entry-top')
    el(top, 'h2', 'wc-entry-heading', 'Entry timing results')
    const levels = el(top, 'div', 'wc-entry-applied')
    const lowerLevel = el(levels, 'span', '', 'Lower ')
    this.appliedLower = el(lowerLevel, 'strong')
    const upperLevel = el(levels, 'span', '', 'Upper ')
    this.appliedUpper = el(upperLevel, 'strong')
    this.cutoff = el(top, 'div', 'wc-entry-cutoff')
    this.legend = el(host, 'ul', 'wc-entry-legend')
    this.legend.setAttribute('aria-label', 'Outcome counts')
    for (const [outcome, name] of Object.entries(outcomes)) {
      const item = el(this.legend, 'li')
      item.dataset.outcome = outcome
      el(item, 'span', 'wc-entry-key').setAttribute('aria-hidden', 'true')
      el(item, 'span', '', name)
      el(item, 'strong')
    }

    const axis = el(host, 'div', 'wc-entry-axis')
    const axisLabel = el(axis, 'span', '', 'One cell per UTC minute start')
    axisLabel.id = id + '-axis'
    this.overflow = el(axis, 'span', 'wc-entry-overflow', 'Scroll to browse')
    this.overflow.hidden = true
    this.strip = el(host, 'div', 'wc-entry-strip')
    this.strip.setAttribute('role', 'group')
    this.strip.setAttribute('aria-labelledby', axisLabel.id)
    this.strip.dir = 'ltr'
    this.strip.addEventListener('click', event => {
      const cell = (event.target as HTMLElement).closest<HTMLButtonElement>('.wc-entry-cell')
      if (cell) this.pick(Number(cell.dataset.index))
    }, { signal })
    this.strip.addEventListener('keydown', event => {
      const { key } = event
      if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return
      const destination = { ArrowLeft: this.selected - 1, ArrowRight: this.selected + 1,
        Home: 0, End: this.cells.length - 1 }[key]
      event.preventDefault()
      this.pick(destination, true)
    }, { signal })

    const detail = el(host, 'div', 'wc-entry-detail')
    this.reading = el(detail, 'div', 'wc-entry-reading')
    this.reading.setAttribute('role', 'status')
    this.reading.setAttribute('aria-atomic', 'true')
    const row = el(this.reading, 'div', 'wc-entry-selected')
    this.selectedTime = el(row, 'div', 'wc-entry-time')
    this.selectedOutcome = el(row, 'strong', 'wc-entry-outcome')
    this.reason = el(this.reading, 'div', 'wc-entry-reason')
    this.evidence = el(this.reading, 'div', 'wc-entry-evidence')
    const steps = el(detail, 'div', 'wc-entry-steps')
    this.previous = button(steps, 'previous-entry-minute', '‹', 'Previous entry minute')
    this.next = button(steps, 'next-entry-minute', '›', 'Next entry minute')
    this.previous.addEventListener('click', () => this.pick(this.selected - 1), { signal })
    this.next.addEventListener('click', () => this.pick(this.selected + 1), { signal })
    host.append(axis, this.legend)
  }

  private toggleAnalysis(): void {
    if (this.state.series !== this.series) this.render()
    if (this.state.entryTiming || this.pending) {
      this.pending = false
      this.state.clearEntryTiming()
    } else {
      const levels = this.state.defaultEntryLevels()
      if (levels) this.state.setEntryTiming(levels.upper, levels.lower)
      else this.pending = true
    }
    this.render()
    if (this.pending) this.lower.focus({ preventScroll: true })
  }

  private showPrices(result: EntryTimingSummary | null): void {
    const tick = this.state.series?.tickSize
    this.upper.step = this.lower.step = tick === undefined ? 'any' : String(tick)
    this.upper.value = result && tick !== undefined ? priceText(result.upper, tick) : ''
    this.lower.value = result && tick !== undefined ? priceText(result.lower, tick) : ''
    this.clearError()
  }

  private clearError(): void {
    this.upper.removeAttribute('aria-invalid')
    this.lower.removeAttribute('aria-invalid')
    setText(this.error, '')
  }

  private commit(): void {
    if (this.state.series !== this.series) {
      this.render()
      return
    }
    this.clearError()
    const lower = this.lower.valueAsNumber
    const upper = this.upper.valueAsNumber
    const fields = [this.lower, this.upper]
    const invalid = fields.filter(input => !Number.isFinite(input.valueAsNumber))
    let message = ''
    if (invalid.length) {
      message = 'Enter both boundary prices.'
    } else if (lower >= upper) {
      invalid.push(this.lower, this.upper)
      message = 'The lower price must be below the upper price.'
    } else {
      try {
        this.state.setEntryTiming(upper, lower)
        this.render()
        this.showPrices(this.state.entryTiming)
        return
      } catch (error) {
        if (!(error instanceof RangeError)) throw error
        const offTick = fields.filter(input => input.validity.stepMismatch)
        invalid.push(...(offTick.length ? offTick : fields))
        message = error.message
      }
    }
    for (const input of invalid) input.setAttribute('aria-invalid', 'true')
    setText(this.error, message)
  }

  private updateCells(result: EntryTimingSummary, previous: EntryTimingSummary | null): void {
    const counts = { upper: 0, lower: 0, neither: 0, ineligible: 0, unknown: 0 }
    const lengthChanged = result.cells.length !== this.cells.length
    const added = this.strip.ownerDocument.createDocumentFragment()
    result.cells.forEach(({ outcome, startMs }, index) => {
      counts[outcome]++
      const prior = previous?.cells[index]
      if (prior?.startMs === startMs && prior.outcome === outcome) return
      let cell = this.cells[index]
      if (!cell) {
        cell = this.strip.ownerDocument.createElement('button')
        cell.type = 'button'
        cell.className = 'wc-entry-cell'
        cell.dataset.index = String(index)
        cell.tabIndex = -1
        pressed(cell, false)
        this.cells.push(cell)
        added.append(cell)
      }
      cell.dataset.outcome = outcome
      cell.dataset.startMs = String(startMs)
      const label = timestamp(startMs) + ' · ' + outcomes[outcome]
      cell.setAttribute('aria-label', label)
      cell.title = label
    })
    if (added.childElementCount) this.strip.append(added)
    for (const cell of this.cells.splice(result.cells.length)) cell.remove()
    for (const item of this.legend.children as HTMLCollectionOf<HTMLElement>) {
      const count = counts[item.dataset.outcome as keyof typeof outcomes]
      setText(item.lastElementChild as HTMLElement, String(count))
    }
    setText(this.cutoff, 'Cutoff ' + timestamp(result.endMs) + ' (exclusive)')
    const tick = this.state.series!.tickSize
    setText(this.appliedLower, priceText(result.lower, tick))
    setText(this.appliedUpper, priceText(result.upper, tick))
    if (lengthChanged) {
      this.host.style.setProperty('--wc-entry-count', String(result.cells.length))
      this.updateOverflow()
    }
  }

  private updateOverflow(): void {
    this.overflow.hidden = this.strip.scrollWidth <= this.strip.clientWidth
  }

  resize(): void {
    if (!this.current) return
    this.updateOverflow()
    this.select(this.selected, false)
  }

  get selection(): EntryTimingCell | undefined { return this.current?.cells[this.selected] }

  selectMinute(timeMs: number): void {
    if (this.current) this.select((timeMs - this.current.startMs) / 60_000, false)
  }

  private pick(index: number, focus = false): void {
    if (!this.cells[index]) return
    this.select(index, focus)
    this.onPick(this.selection!)
  }

  private select(index: number, focus: boolean): void {
    const cell = this.cells[index]
    if (!cell) return
    if (index !== this.selected) this.updateSelection(index)
    if (focus) cell.focus({ preventScroll: true })
    // Only move the strip. The chart and its host can sit inside another scroller.
    const left = cell.offsetLeft - 4
    const right = cell.offsetLeft + cell.offsetWidth + 4
    if (left < this.strip.scrollLeft) this.strip.scrollLeft = left
    else if (right > this.strip.scrollLeft + this.strip.clientWidth) {
      this.strip.scrollLeft = right - this.strip.clientWidth
    }
  }

  private updateSelection(index: number): void {
    const previous = this.cells[this.selected]
    if (previous && this.selected !== index) {
      previous.tabIndex = -1
      pressed(previous, false)
    }
    this.selected = index
    const target = this.cells[index]
    const result = this.current
    const cell = result?.cells[index]
    if (!target || !result || !cell) return
    target.tabIndex = 0
    pressed(target, true)
    this.previous.setAttribute('aria-disabled', String(index === 0))
    this.next.setAttribute('aria-disabled', String(index === this.cells.length - 1))
    if (this.reading.dataset.outcome !== cell.outcome) this.reading.dataset.outcome = cell.outcome
    setText(this.selectedTime, timestamp(cell.startMs) + ' · ' + (index + 1) + ' of ' + this.cells.length)
    setText(this.selectedOutcome, outcomes[cell.outcome])
    const tick = this.state.series!.tickSize
    if (cell.reason === 'touch') {
      setText(this.reason, cell.outcome === 'lower' ? 'The low reached or fell below ' + priceText(result.lower, tick) + '.' :
        'The high reached or exceeded ' + priceText(result.upper, tick) + '.')
    } else if (cell.reason === 'outside') {
      setText(this.reason, 'The opening price of ' + priceText(cell.open!, tick) + ' was on or outside a boundary.')
    } else setText(this.reason, reasons[cell.reason])
    const { evidenceMs, resolutionMs } = cell
    setText(this.evidence, evidenceMs === null || resolutionMs === null ? 'Complete coverage through cutoff' :
      duration(resolutionMs) + ' evidence · ' + timestamp(evidenceMs, resolutionMs < 60_000))
  }

  render(): void {
    const { range, entryTiming: result, series } = this.state
    const active = this.host.ownerDocument.activeElement
    const stripFocused = this.strip.contains(active)
    const seriesChanged = series !== this.series
    this.series = series
    if (seriesChanged || !range || result) this.pending = false
    const open = !!result || this.pending
    const wasOpen = !this.controls.hidden
    if (open !== wasOpen) {
      this.toggle.setAttribute('aria-checked', String(open))
      this.controls.hidden = !open
      if (!open && range && (this.controls.contains(active) || this.host.contains(active))) {
        this.toggle.focus({ preventScroll: true })
      }
    }
    const previous = this.current
    if (seriesChanged || open !== wasOpen || previous?.lower !== result?.lower || previous?.upper !== result?.upper) {
      this.showPrices(result)
    }
    if (result === previous) return
    this.current = result
    this.host.hidden = !result
    if (!result) {
      this.strip.replaceChildren()
      this.cells.length = 0
      this.selected = -1
      setText(this.appliedLower, '')
      setText(this.appliedUpper, '')
      setText(this.reason, '')
      return
    }
    const start = seriesChanged ? undefined : previous?.cells[this.selected]?.startMs
    const index = start !== undefined && start >= result.startMs && start < result.endMs ?
      (start - result.startMs) / 60_000 : 0
    this.updateCells(result, previous)
    this.updateSelection(index)
    if (seriesChanged || previous?.startMs !== result.startMs || previous.endMs !== result.endMs) {
      this.select(index, stripFocused)
    }
  }
}
