import type { BreakoutAttempt, BreakoutDirection, BreakoutSummary, ChartState } from '../core/index.js'
import { button, el, pressed, price, setText } from './format.js'
import type { ChartTime } from './time.js'

let panelId = 0

function outcomeText(attempt: BreakoutAttempt): string {
  switch (attempt.outcome) {
    case 'unconfirmed': return 'Approach · unconfirmed'
    case 'failed': return 'Confirmed · failed to hold'
    case 'held': return 'Confirmed · held'
    case 'pending': return 'Confirmed · hold pending'
    case 'unknown': return attempt.confirmed === null
      ? 'Confirmation unknown · missing close' : 'Hold unknown · missing close'
  }
}

export class BreakoutPanel {
  private readonly toggle: HTMLButtonElement
  private readonly help: HTMLButtonElement
  private readonly controls: HTMLElement
  private readonly input: HTMLInputElement
  private readonly error: HTMLElement
  private readonly markerNotice: HTMLElement
  private readonly up: HTMLButtonElement
  private readonly down: HTMLButtonElement
  private readonly approaches: HTMLElement
  private readonly confirmed: HTMLElement
  private readonly held: HTMLElement
  private readonly definition: HTMLElement
  private readonly gaps: HTMLElement
  private readonly previous: HTMLButtonElement
  private readonly next: HTMLButtonElement
  private readonly reading: HTMLElement
  private readonly attemptMeta: HTMLElement
  private readonly attemptStatus: HTMLElement
  private current: BreakoutSummary | null = null
  private zone!: ChartTime
  private selection: number | null = null
  private displayedLevel: number | null = null
  private pendingDirection: BreakoutDirection | null = null

  constructor(summary: HTMLElement, private readonly state: ChartState, signal: AbortSignal) {
    const panel = el(summary, 'section', 'wc-breakout-panel')
    panel.setAttribute('aria-label', 'Breakout analysis')
    const head = el(panel, 'div', 'wc-breakout-head')
    const title = el(head, 'div', 'wc-breakout-title')
    const heading = el(title, 'h2', 'wc-breakout-heading')
    const switchLabel = el(heading, 'label', '', 'Breakouts')
    el(title, 'span', 'wc-breakout-basis', '1m evidence')
    const actions = el(head, 'div', 'wc-breakout-actions')
    this.help = button(actions, 'breakout-help', '', 'Breakout rules')
    el(this.help, 'span', '', '?').setAttribute('aria-hidden', 'true')
    this.toggle = button(actions, 'breakout', '')
    el(this.toggle, 'span', 'wc-breakout-switch').setAttribute('aria-hidden', 'true')
    this.toggle.setAttribute('role', 'switch')
    this.toggle.setAttribute('aria-checked', 'false')
    const id = 'wc-breakout-controls-' + ++panelId
    this.toggle.id = id + '-switch'
    switchLabel.htmlFor = this.toggle.id
    this.definition = el(panel, 'p', 'wc-breakout-definition')
    this.definition.id = id + '-definition'
    this.help.setAttribute('aria-controls', this.definition.id)
    this.expandHelp(false)
    this.help.addEventListener('click', () => this.expandHelp(this.definition.hidden), { signal })
    panel.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented || this.definition.hidden) return
      event.preventDefault()
      this.expandHelp(false)
      this.help.focus({ preventScroll: true })
    }, { signal })

    const controls = this.controls = el(panel, 'div', 'wc-breakout-controls')
    controls.id = id
    controls.hidden = true
    this.toggle.setAttribute('aria-controls', controls.id)
    this.toggle.addEventListener('click', () => {
      if (state.breakout || this.pendingDirection) {
        this.pendingDirection = null
        state.clearBreakout()
        this.render()
      } else {
        const level = state.defaultBreakoutLevel()
        if (level === null) {
          this.pendingDirection = 'up'
          this.render()
          this.input.focus({ preventScroll: true })
        } else state.setBreakout(level, 'up')
      }
    }, { signal })

    const config = el(controls, 'div', 'wc-breakout-config')
    const label = el(config, 'label', 'wc-breakout-level')
    el(label, 'span', '', 'Level')
    this.input = el(label, 'input')
    this.input.type = 'number'
    this.input.inputMode = 'decimal'
    this.input.setAttribute('aria-label', 'Breakout level')
    this.input.addEventListener('change', () => this.commit(), { signal })
    this.input.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault()
        this.commit()
      } else if (event.key === 'Escape') {
        const edited = this.input.getAttribute('aria-invalid') === 'true' ||
          (this.input.value !== '' && this.input.valueAsNumber !== this.displayedLevel) ||
          (this.input.value === '' && this.displayedLevel !== null)
        if (edited) event.preventDefault()
        this.showLevel(state.breakout?.level ?? null)
      }
    }, { signal })
    const directionField = el(config, 'div', 'wc-breakout-direction')
    el(directionField, 'span', '', 'Direction').setAttribute('aria-hidden', 'true')
    const direction = el(directionField, 'div', 'wc-segment')
    direction.setAttribute('role', 'group')
    direction.setAttribute('aria-label', 'Breakout direction')
    this.up = button(direction, 'breakout-up', 'Up')
    this.down = button(direction, 'breakout-down', 'Down')
    this.up.addEventListener('click', () => this.chooseDirection('up'), { signal })
    this.down.addEventListener('click', () => this.chooseDirection('down'), { signal })

    this.error = el(controls, 'div', 'wc-breakout-error')
    this.error.id = controls.id + '-error'
    this.error.setAttribute('role', 'status')
    this.input.setAttribute('aria-describedby', this.error.id)
    const metrics = el(controls, 'div', 'wc-breakout-metrics')
    metrics.setAttribute('role', 'group')
    metrics.setAttribute('aria-label', 'Breakout counts')
    const metric = (name: string, cls: string) => {
      const entry = el(metrics, 'div')
      const label = el(entry, 'span', 'wc-breakout-metric-label', name)
      el(label, 'span', 'wc-breakout-marker', cls === 'wc-held' ? '✓' : '').setAttribute('aria-hidden', 'true')
      return el(entry, 'strong', cls, '–')
    }
    this.approaches = metric('Approaches', 'wc-approaches')
    this.confirmed = metric('Confirmed', 'wc-confirmed')
    this.held = metric('Held', 'wc-held')
    this.markerNotice = el(controls, 'div', 'wc-breakout-marker-notice')
    this.gaps = el(controls, 'div', 'wc-breakout-gaps')

    const navigation = el(controls, 'div', 'wc-breakout-navigation')
    this.reading = el(navigation, 'div', 'wc-breakout-reading')
    this.reading.setAttribute('role', 'status')
    this.reading.setAttribute('aria-atomic', 'true')
    this.attemptMeta = el(this.reading, 'div', 'wc-breakout-attempt-meta')
    this.attemptStatus = el(this.reading, 'div', 'wc-breakout-attempt-status')
    const steps = el(navigation, 'div', 'wc-breakout-steps')
    this.previous = button(steps, 'previous-breakout', '', 'Previous breakout attempt')
    this.next = button(steps, 'next-breakout', '', 'Next breakout attempt')
    this.previous.addEventListener('click', () => this.step(-1), { signal })
    this.next.addEventListener('click', () => this.step(1), { signal })
    this.showDirection('up')
  }

  private expandHelp(open: boolean): void {
    this.definition.hidden = !open
    this.help.setAttribute('aria-expanded', String(open))
  }

  private showLevel(level: number | null): void {
    const tick = this.state.series?.tickSize
    this.displayedLevel = level
    this.input.step = tick === undefined ? 'any' : String(tick)
    this.input.value = level === null || tick === undefined ? '' : price(level, tick)
    this.input.removeAttribute('aria-invalid')
    setText(this.error, '')
  }

  private chooseDirection(direction: BreakoutDirection): void {
    if (this.pendingDirection && !Number.isFinite(this.input.valueAsNumber)) {
      this.pendingDirection = direction
      this.showDirection(direction)
    } else this.commit(direction)
  }

  private showDirection(direction: BreakoutDirection): void {
    pressed(this.up, direction === 'up')
    pressed(this.down, direction === 'down')
    const approachFrom = direction === 'up' ? 'below' : 'above'
    const breakTo = direction === 'up' ? 'above' : 'below'
    setText(this.definition, 'Drag the line or edit its price. After a close ' + approachFrom +
      ', a touch in the next minute counts as an approach. A close ' + breakTo + ' confirms it. Two more in a row mean it held.')
  }

  private commit(direction: BreakoutDirection = this.state.breakout?.direction ?? this.pendingDirection ?? 'up'): void {
    if (!this.state.range || this.controls.hidden) return
    try {
      const level = this.input.valueAsNumber
      if (!Number.isFinite(level)) throw new RangeError('Enter a breakout price.')
      this.state.setBreakout(level, direction)
      this.pendingDirection = null
      this.showLevel(this.state.breakout!.level)
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      this.input.setAttribute('aria-invalid', 'true')
      setText(this.error, error.message)
    }
  }

  private step(by: number): void {
    const attempts = this.state.breakout?.attempts
    if (!attempts) return
    const index = attempts.findIndex(attempt => attempt.startMs === this.state.breakoutSelectionMs)
    const next = index < 0 ? attempts[by > 0 ? 0 : attempts.length - 1] : attempts[index + by]
    if (next) this.state.selectBreakout(next.startMs)
  }

  render(zone = this.zone): void {
    const { breakout, breakoutSelectionMs: selected, range } = this.state
    if (!range || breakout) this.pendingDirection = null
    if (!range && !this.definition.hidden) this.expandHelp(false)
    const open = !!breakout || this.pendingDirection !== null
    const wasOpen = !this.controls.hidden
    if (wasOpen !== open) {
      this.toggle.setAttribute('aria-checked', String(open))
      if (!open && range && this.controls.contains(this.controls.ownerDocument.activeElement)) {
        this.toggle.focus({ preventScroll: true })
      }
      this.controls.hidden = !open
    }
    setText(this.markerNotice, this.state.timeframeMs < 60_000 ? 'Markers hidden on seconds charts' : '')
    const level = breakout?.level ?? null
    if (this.displayedLevel !== level || wasOpen !== open ||
      (breakout && this.current && (breakout.startMs !== this.current.startMs || breakout.endMs !== this.current.endMs))) {
      this.showLevel(level)
    }
    if (breakout === this.current && selected === this.selection && wasOpen === open && zone === this.zone) return
    this.zone = zone
    this.current = breakout
    this.selection = selected
    this.showDirection(breakout?.direction ?? this.pendingDirection ?? 'up')
    if (!open) return
    setText(this.approaches, String(breakout?.approaches ?? '–'))
    setText(this.confirmed, String(breakout?.confirmed ?? '–'))
    setText(this.held, String(breakout?.held ?? '–'))
    const unknown = breakout?.unknownMinutes ?? 0
    setText(this.gaps, unknown ? unknown + (unknown === 1 ? ' minute' : ' minutes') + ' with unknown approach status' : '')
    const attempts = breakout?.attempts ?? []
    const index = attempts.findIndex(attempt => attempt.startMs === selected)
    const attempt = attempts[index]
    // Keep the navigation control focused when the user reaches either end.
    this.previous.setAttribute('aria-disabled', String(!attempts.length || index === 0))
    this.next.setAttribute('aria-disabled', String(index + 1 >= attempts.length))
    if (attempt) {
      this.reading.dataset.outcome = attempt.outcome
      const t = attempt.startMs
      setText(this.attemptMeta, (index + 1) + ' of ' + attempts.length + ' · ' +
        zone.dayLabel(t) + ' ' + zone.clock(t) + ' ' + zone.label)
      setText(this.attemptStatus, outcomeText(attempt))
    } else {
      delete this.reading.dataset.outcome
      setText(this.attemptMeta, attempts.length ? 'Select a breakout attempt' : breakout ? 'No approaches observed' : 'Enter a level to begin')
      setText(this.attemptStatus, '')
    }
  }
}
