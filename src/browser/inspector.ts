import type { Bar, Bucket, CandleChange, CandleSummary, Change, ChangeValue, ChartState, Detail, Evidence,
  Inspection, Slot } from '../core/index.js'
import { button, coverageNotes, duration, el, pressed, price, setHidden, setText, slotBar, volumeText } from './format.js'
import { drawStrip, rank, sides } from './strip.js'
import type { ChartTime } from './time.js'

const fields = ['open', 'high', 'low', 'close', 'volume'] as const
const initialEvents = 100
const capitalize = (s: string) => s[0].toUpperCase() + s.slice(1)
const sameBar = (a: Bar | null, b: Bar | null) => fields.every(key => a?.[key] === b?.[key])
type Item = { time: number, kind: string, text: string, rank?: string, extra?: string }
type LevelPanel = {
  answer: HTMLElement
  firstTime: HTMLElement
  comparison: HTMLElement
  reason: HTMLElement
  levels: HTMLInputElement[]
  restore: HTMLButtonElement
  error: HTMLElement
}
type Recording = { coverage: HTMLElement, prices: HTMLElement, note: HTMLElement }

function outcome(order: Inspection, base: number, quotes: boolean, zone: ChartTime) {
  const answer = quotes
    ? { upper: 'Upper seen first', lower: 'Lower seen first', neither: 'Neither level seen', unknown: 'Order unknown' }[order.first]
    : { upper: 'Upper first', lower: 'Lower first', neither: 'Neither level hit', unknown: 'Order unknown' }[order.first]
  const hit = order.first === 'upper' || order.first === 'lower' ? order[order.first] : null
  const time = hit && typeof hit !== 'string' ? zone.clock(hit.observedMs, true, base % 1000 !== 0) : ''
  return { answer, time }
}

function difference(before: ChangeValue, after: ChangeValue, tick: number, quotes: boolean): string {
  const label = (key: typeof fields[number], partialStart?: true) => key === 'open' && partialStart ? 'First quote'
    : quotes && key === 'volume' ? 'Quotes' : capitalize(key)
  const format = (key: typeof fields[number], n: number | null) => n === null ? 'unknown'
    : key === 'volume' ? String(n) : price(n, tick)
  const describe = (value: ChangeValue) => value === 'missing' ? 'Missing' : value === 'empty' ? 'Verified empty'
    : fields.map(key => label(key, value.partialStart) + ' ' + format(key, value[key])).join(' · ')
  if (typeof before === 'string' || typeof after === 'string') return describe(before) + ' → ' + describe(after)
  return fields.flatMap(key => {
    const from = label(key, before.partialStart)
    const to = label(key, after.partialStart)
    if (from === to && before[key] === after[key]) return []
    return from + ' ' + format(key, before[key]) + ' → ' + (from === to ? '' : to + ' ') + format(key, after[key])
  }).join(' · ')
}

function describeChange(change: Change, tick: number, quotes: boolean): string {
  const value = (slot: Slot) => slotBar(slot) ? slot : 'empty' in slot ? 'empty' : 'missing'
  return difference(value(change.before), value(change.after), tick, quotes)
}

function latestText(change: CandleChange, parent: number, tick: number, quotes: boolean, zone: ChartTime): string {
  const { before, after, parentBefore, parentAfter, startMs, durationMs, count, kind, via } = change
  const when = zone.clock(startMs, durationMs < 60_000, durationMs % 1000 !== 0) + ' ' + zone.label
  const action = { correction: 'Correction', backfill: 'Backfill', 'source-change': 'Source change',
    'history-refresh': 'History refresh' }[kind]
  const source = { stream: 'Received via stream', history: 'History refresh', recovery: 'First seen during recovery' }[via]
  const incomplete = [parentBefore, parentAfter].some(value => typeof value === 'object' && value.volume === null)
  const unit = incomplete ? 'OHLC' : quotes ? 'OHLC and quote count' : 'OHLCV'
  const period = parent === 60_000 ? 'Minute' : duration(parent) + ' candle'
  const parentResult = change.parentUnchanged ? period + ' ' + unit + ' unchanged'
    : parent === durationMs ? '' : period + ' · ' + difference(parentBefore, parentAfter, tick, quotes)
  return [change.beforePin && 'Before pinning', count > 1 && count + ' changes together · Earliest interval',
    action + ' at ' + when, difference(before, after, tick, quotes),
    parentResult, source !== action && source].filter(Boolean).join(' · ')
}

function items(detail: Detail, source: Evidence, base: number, tick: number, quotes: boolean, zone: ChartTime,
  showLevelComparison: boolean): Item[] {
  const list: Item[] = []
  const time = (t: number) => zone.clock(t, true, base % 1000 !== 0)
  for (const side of showLevelComparison ? sides : []) {
    const hit = source.inspection[side]
    if (typeof hit === 'string') continue
    list.push({
      time: hit.observedMs, rank: rank(source.inspection, side),
      kind: 'hit wc-' + side,
      text: capitalize(side) + ' ' + time(hit.observedMs) + (hit.firstProven ? '' : ' · Earlier hit possible'),
    })
  }
  for (const change of detail.changes) {
    const summary = describeChange(change, tick, quotes)
    const long = summary.includes(' · ')
    list.push({
      time: change.startMs, kind: 'change', text: time(change.startMs) + ' ' + (long ? 'Multiple changes' : summary),
      extra: long ? summary : undefined,
    })
  }
  // Contiguous gaps and verified empties are distinct runs, even when neither has a price.
  const slots = source.slots
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]
    if (slotBar(slot)) continue
    const key = 'missing' in slot ? 'missing' : 'empty'
    let last = i
    while (last + 1 < slots.length && key in slots[last + 1]) last++
    const range = time(slot.startMs) + (last > i ? '–' + time(slots[last].startMs) : '')
    list.push({
      time: slot.startMs, kind: key === 'missing' ? 'gap' : 'empty',
      text: (key === 'missing' ? 'Gap ' : 'Verified empty ') + range,
    })
    i = last
  }
  return list.sort((a, b) => a.time - b.time)
}

export class Inspector {
  readonly host: HTMLElement
  readonly magnify: HTMLButtonElement
  private readonly info: HTMLElement
  private readonly bounds: HTMLElement
  private readonly coverage: HTMLElement
  private readonly prices: HTMLElement
  private readonly sourceText: HTMLElement
  private readonly displayChange: HTMLElement
  private readonly observationChange: HTMLElement
  private readonly prompt: HTMLElement
  private readonly hint: HTMLElement
  private readonly key?: HTMLElement
  private readonly missingMinutes?: HTMLElement
  private readonly sheet: HTMLElement
  private readonly title: HTMLElement
  private readonly interval: HTMLElement
  private readonly pin: HTMLButtonElement
  private readonly seen: HTMLButtonElement
  private readonly now: HTMLButtonElement
  private readonly versions: HTMLElement
  private readonly summary: HTMLElement
  private readonly levelPanel?: LevelPanel
  private readonly recording?: Recording
  private readonly strip: HTMLCanvasElement
  private readonly list: HTMLElement
  private readonly more: HTMLButtonElement
  private readonly focus: HTMLElement
  private readonly focused: HTMLElement
  private readonly extra: HTMLElement
  private readonly full: HTMLButtonElement
  private detail: Detail | null = null
  private displayedLevels: { upper: number, lower: number } | null = null
  private asSeen = false
  private singleSlot = false
  private focusMs: number | null = null
  private listItems: Item[] = []
  private eventLimit = initialEvents
  private width = 0
  private height = 0
  private ratio = 0
  private dirty = true
  private source: Evidence | null = null
  private zone!: ChartTime

  constructor(root: HTMLElement, private state: ChartState, signal: AbortSignal, private request: () => void,
    private quotes = false, showLevelComparison = true) {
    const host = this.host = el(root, 'section', 'wc-inspector')
    if (!showLevelComparison) host.classList.add('wc-observations')
    host.setAttribute('aria-label', 'Candle inspector')
    this.info = el(host, 'div', 'wc-candle-info')
    this.bounds = el(this.info, 'strong', 'wc-candle-bounds')
    this.coverage = el(this.info, 'span', 'wc-candle-coverage')
    this.prices = el(this.info, 'span', 'wc-candle-prices')
    this.sourceText = el(this.info, 'span', 'wc-candle-source')
    this.magnify = button(this.info, 'magnify', 'Magnify', 'Magnify')
    this.magnify.hidden = true
    this.magnify.title = 'Inspect one-minute candles. Hold a closed 5m or 15m candle or press M on the chart.'
    const latest = el(host, 'div', 'wc-latest')
    this.displayChange = el(latest, 'div', 'wc-latest-display')
    this.observationChange = el(latest, 'div', 'wc-latest-observation')
    this.prompt = el(host, 'div', 'wc-prompt')
    this.hint = el(this.prompt, 'span')
    if (quotes) {
      const key = this.key = el(this.prompt, 'div', 'wc-key')
      this.missingMinutes = el(key, 'span', '', 'Missing minutes')
      el(key, 'span', '', 'No prices')
    }
    this.sheet = el(host, 'div', 'wc-sheet')
    this.sheet.hidden = true
    const head = el(this.sheet, 'div', 'wc-head')
    const heading = el(head, 'div', 'wc-heading')
    this.title = el(heading, 'strong', 'wc-title')
    this.interval = el(heading, 'span', 'wc-interval')
    this.pin = button(head, 'pin', 'Pin')
    this.pin.addEventListener('click', () => {
      if (state.detail?.seen) state.clearPin()
      else state.pin()
      const notice = root.querySelector<HTMLElement>('.wc-pin-notice')
      if (notice) setText(notice, '')
    }, { signal })
    this.summary = el(head, 'div', 'wc-changes-summary')
    this.summary.setAttribute('role', 'status')
    const versions = this.versions = el(head, 'div', 'wc-segment wc-versions')
    versions.setAttribute('role', 'group')
    versions.setAttribute('aria-label', 'Evidence version')
    this.seen = button(versions, 'seen', 'As seen')
    this.now = button(versions, 'now', 'Now')
    for (const [i, control] of [this.seen, this.now].entries()) {
      control.addEventListener('click', () => {
        this.asSeen = i === 0
        this.request()
      }, { signal })
    }
    const content = el(this.sheet, 'div', 'wc-content')
    if (showLevelComparison) this.levelPanel = this.createLevelPanel(content, signal)
    const plot = el(content, 'div', 'wc-evidence')
    if (!showLevelComparison) {
      const row = el(plot, 'div', 'wc-recording')
      row.setAttribute('role', 'status')
      row.setAttribute('aria-atomic', 'true')
      this.recording = {
        coverage: el(row, 'strong', 'wc-recording-coverage'),
        prices: el(row, 'span', 'wc-recording-prices'),
        note: el(row, 'span', 'wc-recording-note'),
      }
    }
    this.strip = el(plot, 'canvas', 'wc-strip')
    this.strip.setAttribute('role', 'img')
    this.focus = el(plot, 'div', 'wc-focus')
    this.focus.hidden = true
    this.focused = el(this.focus, 'span')
    this.full = button(this.focus, 'close-focus', 'Full interval')
    this.full.addEventListener('click', () => {
      const last = this.list.querySelector<HTMLButtonElement>('[aria-pressed=true]')
      this.focusMs = null
      last?.focus({ preventScroll: true })
      this.dirty = true
      this.request()
    }, { signal })
    this.extra = el(plot, 'div', 'wc-extra')
    this.list = el(plot, 'div', 'wc-events')
    this.list.setAttribute('role', 'group')
    this.list.setAttribute('aria-label', showLevelComparison ? 'Observations in time order. Choose one to focus.'
      : 'Gaps and changes. Choose one to focus.')
    this.more = button(this.list, 'more-events', '')
    this.more.addEventListener('click', () => {
      const firstNew = this.eventLimit
      this.eventLimit *= 2
      this.renderEvents(firstNew)
    }, { signal })
    this.list.addEventListener('click', event => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-event-ms]')
      if (!btn) return
      const ms = Number(btn.dataset.eventMs)
      this.focusMs = this.focusMs === ms ? null : ms
      this.dirty = true
      this.request()
    }, { signal })
  }

  private createLevelPanel(content: HTMLElement, signal: AbortSignal): LevelPanel {
    const settings = el(content, 'div', 'wc-results')
    const live = el(settings, 'div', 'wc-outcome')
    live.setAttribute('role', 'status')
    live.setAttribute('aria-atomic', 'true')
    el(live, 'div', 'wc-question', this.quotes
      ? 'Which price level was seen first?' : 'Which price level was reached first?')
    const answer = el(live, 'h2', 'wc-answer')
    const firstTime = el(live, 'div', 'wc-first-time')
    const comparison = el(live, 'div', 'wc-comparison')
    const reason = el(live, 'div', 'wc-reason')
    const controls = el(settings, 'div', 'wc-controls')
    const levels = sides.map(side => {
      const label = el(controls, 'label', 'wc-level wc-' + side)
      el(label, 'span', '', capitalize(side))
      const input = el(label, 'input')
      input.type = 'number'
      input.inputMode = 'decimal'
      input.dataset.level = side
      input.setAttribute('aria-label', capitalize(side) + ' level')
      input.addEventListener('change', this.commit, { signal })
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); this.commit() }
        if (event.key === 'Escape') this.resetInputs()
      }, { signal })
      return input
    })
    const restore = button(settings, 'restore', 'Restore levels')
    restore.addEventListener('click', () => {
      this.state.restoreLevels()
      this.resetInputs()
    }, { signal })
    const error = el(settings, 'div', 'wc-error')
    error.setAttribute('role', 'alert')
    return { answer, firstTime, comparison, reason, levels, restore, error }
  }

  private commit = () => {
    if (!this.levelPanel) return
    const { levels, error } = this.levelPanel
    try {
      this.state.setLevels(levels[0].valueAsNumber, levels[1].valueAsNumber)
      this.resetInputs()
    } catch (err) {
      if (!(err instanceof RangeError)) throw err
      setText(error, err.message)
      for (const input of levels) input.setAttribute('aria-invalid', 'true')
    }
  }

  private resetInputs(): void {
    const detail = this.state.detail
    if (!detail || !this.state.series || !this.levelPanel) return
    const tick = this.state.series.tickSize
    this.levelPanel.levels.forEach((input, i) => {
      input.step = String(tick)
      input.value = price(detail[sides[i]], tick)
      input.removeAttribute('aria-invalid')
    })
    // Record what was actually committed. A later animation frame for this
    // edit must not overwrite typing that has already started in the other field.
    this.displayedLevels = { upper: detail.upper, lower: detail.lower }
    setText(this.levelPanel.error, '')
  }

  private updateText(detail: Detail, source: Evidence, base: number, tick: number): void {
    const { seen, changes } = detail
    const pinned = !!seen
    if (this.recording && this.quotes) {
      setText(this.title, 'Recorded quotes')
    } else {
      const span = detail.endMs - detail.startMs
      setText(this.title, this.zone.clock(detail.startMs, span < 60_000) + ' ' + this.zone.label)
      setText(this.interval, duration(span) + ' candle · ' + duration(base) + (span === base ? ' bar' : ' bars'))
    }
    setText(this.pin, pinned ? 'Release candle' : 'Pin')
    this.pin.title = pinned ? 'Release this pin' : this.levelPanel ? 'Save these levels and observations'
      : 'Save these ' + (this.quotes ? 'quotes' : 'observations') + ' to compare with later updates'
    pressed(this.pin, pinned)
    this.versions.hidden = !!this.recording && !pinned
    pressed(this.seen, this.asSeen)
    pressed(this.now, !this.asSeen)
    this.seen.disabled = !pinned
    this.seen.title = pinned ? 'Show the original observations' : 'Pin to compare observations'
    this.now.disabled = !pinned
    // A sub-minute pin can gain or lose proof of the minute open without
    // any observation inside the pin changing.
    const openChanged = !!seen && seen.resolvedStarts?.size !== detail.now.resolvedStarts?.size
    this.summary.dataset.changed = String(changes.length > 0 || openChanged)
    if (seen && (changes.length || openChanged)) {
      const unit = base === 1000 ? 'second' : 'bar'
      const was = this.levelPanel && outcome(seen.inspection, base, this.quotes, this.zone).answer
      const now = this.levelPanel && outcome(detail.now.inspection, base, this.quotes, this.zone).answer
      const summary = changes.length
        ? changes.length + ' changed ' + unit + (changes.length === 1 ? '' : 's') +
          (this.quotes ? ' · OHLC and quote count ' : ' · OHLCV ') +
          (sameBar(seen.bar, detail.now.bar) ? 'unchanged' : 'changed')
        : (detail.now.resolvedStarts?.size ? 'Minute open resolved' : 'Minute open now uncertain') +
          ' · Pinned observations unchanged'
      setText(this.summary, summary + (was !== now ? ' · ' + was + ' → ' + now : ''))
    } else setText(this.summary, pinned ? 'No changes since pinning' : '')
    this.listItems = items(detail, source, base, tick, this.quotes, this.zone, !!this.levelPanel)
    this.renderEvents()
    if (this.recording) this.updateRecording(this.recording, detail, source, base, tick)
    if (this.levelPanel) this.updateLevels(this.levelPanel, detail, source, base)
  }

  private updateRecording(row: Recording, detail: Detail, source: Evidence, base: number, tick: number): void {
    // Multiple quotes can share a timestamp. Count each priced interval once,
    // independently of both the quote total and the displayed minute history.
    const { slots, bar } = source
    const other = this.asSeen ? detail.now : detail.seen
    let priced = 0
    let firstMs: number | undefined
    let positions = 0
    for (const [i, slot] of slots.entries()) {
      if (slotBar(slot)) {
        firstMs ??= slot.startMs
        priced++
        positions++
      } else if (other && slotBar(other.slots[i])) positions++
    }
    // A single timestamp has no price sequence to plot. Keep the same
    // layout across versions, including when a correction adds a new slot.
    this.singleSlot = positions <= 1
    setText(this.full, this.singleSlot ? 'Close detail' : 'Full interval')
    const unit = base === 1000 ? 'second' : duration(base) + ' bar'
    const coverage = priced + ' of ' + slots.length + ' ' + unit + (slots.length === 1 ? '' : 's') +
      (this.quotes ? ' with quotes' : ' with prices')
    const total = bar && (this.quotes ? bar.volume + (bar.volume === 1 ? ' quote' : ' quotes') : 'Volume ' + bar.volume)
    const first = detail.seen && source.partialStart && bar ? ' · First quote ' + price(bar.open, tick) : ''
    const prices = bar ? total + first + ' · High ' + price(bar.high, tick) + ' · Low ' + price(bar.low, tick) : 'No prices recorded'
    let note = ''
    if (firstMs !== undefined) {
      const time = this.zone.clock(firstMs, true, base % 1000 !== 0) + ' ' + this.zone.label
      if (this.quotes && base === 1000 && priced === 1 && bar) {
        note = bar.volume === 1 ? 'One quote recorded at ' + time + '.'
          : 'All ' + bar.volume + ' quotes share one timestamp, ' + time + '.'
      } else if (source.inspection.provisionalOpen) {
        note = firstMs === detail.startMs ? 'Recording began mid-minute.' : 'Prices before ' + time + ' are unknown.'
      }
    }
    setText(row.coverage, coverage)
    setText(row.prices, prices)
    setText(row.note, note)
    row.note.hidden = !note
    this.strip.setAttribute('aria-label', coverage + '. ' + prices + '.')
  }

  private updateLevels(panel: LevelPanel, detail: Detail, source: Evidence, base: number): void {
    const { seen, upper, lower } = detail
    const { inspection: order } = source
    const resolution = duration(base)
    const { answer, time } = outcome(order, base, this.quotes, this.zone)
    panel.answer.dataset.first = order.first
    setText(panel.answer, answer)
    setText(panel.firstTime, time && time + ' ' + this.zone.label)
    // Describe the other version at the same levels, including edits after pinning.
    let comparison = ''
    if (seen) {
      const other = outcome((this.asSeen ? detail.now : seen).inspection, base, this.quotes, this.zone)
      if (other.answer !== answer || other.time !== time) {
        comparison = (this.asSeen ? 'Now' : 'As seen') + ' · ' + other.answer + (other.time && ' at ' + other.time)
      }
    }
    setText(panel.comparison, comparison)
    const reasons: string[] = []
    if (order.first === 'unknown') reasons.push(order.reason === 'same-slot'
      ? 'Both levels first appear in the same ' + (base === 1000 ? 'second.' : resolution + ' bar.')
      : 'Missing coverage could change the order.')
    if (order.provisionalOpen) reasons.push('The observed open is provisional.')
    for (const side of sides) {
      if (order[side] === 'no-hit' && order.first !== 'neither') {
        reasons.push(capitalize(side) + (this.quotes ? ' level not observed.' : ' level not reached.'))
      }
      if (order[side] === 'unknown' && order.first !== 'unknown') reasons.push(capitalize(side) + ' touch unknown due to a gap.')
    }
    if (this.quotes) reasons.push('Received quotes only. Market coverage is unverified.')
    setText(panel.reason, reasons.join(' '))
    panel.restore.hidden = !seen || (upper === detail.originalUpper && lower === detail.originalLower)
    if (!this.detail || this.detail.startMs !== detail.startMs || this.detail.endMs !== detail.endMs ||
      this.displayedLevels?.upper !== upper || this.displayedLevels.lower !== lower) this.resetInputs()
    this.strip.setAttribute('aria-label', resolution + (this.quotes ? ' received quotes. ' : ' source bars. ') + answer + '. ' +
      this.listItems.filter(item => item.rank).map(item => item.text).join('. '))
  }

  // A sparse 4h candle can contain thousands of separate gaps. Keep hits
  // and the current focus in time order while revealing the rest in batches.
  private renderEvents(firstNew = Infinity): void {
    const focused = this.list.ownerDocument.activeElement as HTMLElement | null
    const previous = this.list.contains(focused) ? focused?.dataset.eventMs : null
    const fragment = this.list.ownerDocument.createDocumentFragment()
    let nextFocus: HTMLButtonElement | undefined
    let hidden = 0
    for (const [i, item] of this.listItems.entries()) {
      if (i >= this.eventLimit && !item.rank && item.time !== this.focusMs && String(item.time) !== previous) {
        if (!hidden) fragment.append(this.more)
        hidden++
        continue
      }
      const btn = this.list.ownerDocument.createElement('button')
      btn.type = 'button'
      btn.className = 'wc-event wc-' + item.kind
      btn.dataset.eventMs = String(item.time)
      btn.title = 'Focus on ' + this.zone.clock(item.time, true, item.time % 1000 !== 0) + ' ' + this.zone.label
      pressed(btn, item.time === this.focusMs)
      if (item.rank) el(btn, 'b', '', item.rank)
      el(btn, 'span', '', item.text)
      if (!nextFocus && (btn.dataset.eventMs === previous || (i >= firstNew && !item.rank))) nextFocus = btn
      fragment.append(btn)
    }
    if (hidden) setText(this.more, 'Show more · ' + hidden.toLocaleString('en-US') + ' remaining')
    this.list.replaceChildren(fragment)
    if (firstNew !== Infinity) nextFocus?.focus()
    else if (focused === this.more) (hidden ? this.more : this.pin).focus({ preventScroll: true })
    else if (previous) (nextFocus ?? this.pin).focus({ preventScroll: true })
  }

  private showCandle(candle: CandleSummary | null, hover: boolean): void {
    setHidden(this.info, !candle)
    if (!candle) {
      setText(this.displayChange, '')
      setText(this.observationChange, '')
      return
    }
    const { startMs, endMs, bar, coverage: c, source, volume, change } = candle
    const tick = this.state.series!.tickSize
    const type = { history: 'Minute history', mixed: 'Mixed history and live observations',
      live: this.quotes ? 'Received quotes' : 'Live observations', none: '' }[source]
    const historical = source === 'history' || source === 'mixed'
    const detail = hover ? null : this.state.detail
    const overlap = historical && !!detail
    const recorded = this.recording && this.quotes && source === 'live' && !candle.forming && bar &&
      detail?.startMs === startMs && detail.endMs === endMs
    const evidence = this.quotes ? 'quotes' : 'observations'
    const context = !overlap ? (historical ? 'No second-level evidence in published OHLC.' : '')
      : this.levelPanel ? 'Order uses ' + (detail.seen ? 'pinned ' : 'received ') + evidence + '.'
      : (detail.seen ? 'Pinned ' : 'Received ') + evidence + ' shown separately.'
    const seconds = endMs - startMs < 60_000
    const base = this.state.series!.baseMs
    const unit = !seconds ? 'minute' : base === 1000 ? 'second' : duration(base) + ' bar'
    const count = c.expected ? c.priced + ' of ' + c.expected + ' ' + unit + (c.expected === 1 ? '' : 's') + ' with prices' : ''
    setText(this.bounds, (hover ? 'Hover · ' : '') +
      this.zone.interval(startMs, endMs, this.quotes ? this.state.displayFrontierMs! : undefined))
    const status = recorded && !c.missing && !c.empty && !c.expired
      ? ['Closed', c.partial && 'Sparse quotes']
      : [candle.forming ? 'Forming' : 'Closed', count, coverageNotes(c)]
    setText(this.coverage, status.filter(Boolean).join(' · '))
    const fields = bar ? ['O', 'H', 'L', 'C'].map((key, i) =>
      key + ' ' + (i === 0 && candle.partialStart ? '–' : price([bar.open, bar.high, bar.low, bar.close][i], tick))
    ).join('  ') : 'No prices'
    const prices = overlap ? (source === 'history' ? 'Published OHLC' : 'Published and observed OHLC') : type
    const total = overlap && this.quotes && source === 'history' ? 'No quote count in history'
      : volumeText(volume, seconds ? 0 : c.expected)
    setText(this.prices, recorded ? fields : fields + ' · ' + total)
    const sourceLabel = this.state.receiptTime && !detail ? 'Quote arrival time at the relay' : prices
    const start = candle.partialStart && bar && 'First quote ' + price(bar.open, tick) + ' · Waiting for the opening price.'
    setText(this.sourceText, [sourceLabel, start, candle.stale && 'Stale history', context].filter(Boolean).join(' · '))

    // The displayed price history and a previously pinned strip can change
    // independently. Ordinary live candles need just one change record.
    const separate = detail?.seen && (historical || change?.kind === 'source-change')
    const observed = separate && detail.observationChange
    const describe = (value: CandleChange) => latestText(value, endMs - startMs, tick, this.quotes, this.zone)
    setText(this.displayChange, change ? (separate ? 'Chart prices · ' : '') + describe(change) : '')
    setText(this.observationChange, observed ? 'Pinned ' + evidence + ' · ' + describe(observed) : '')
  }

  render(dpr: number, zone: ChartTime, hoverMs?: number, history?: Bucket['history'], partialStart = false): void {
    const zoneChanged = this.zone !== zone
    this.zone = zone
    const detail = this.state.detail
    const selected = this.state.candle
    const hover = hoverMs !== undefined && hoverMs !== selected?.startMs && !detail?.seen
      ? this.state.candleAt(hoverMs) : null
    this.showCandle(hover ?? selected, !!hover && !!selected)
    setHidden(this.prompt, !!(hover || selected || detail))
    if (!detail) {
      const seconds = this.state.timeframeMs < 60_000
      const waiting = seconds && this.state.displayFrontierMs === null
      if (this.key) setHidden(this.key, waiting)
      if (this.missingMinutes) setHidden(this.missingMinutes, seconds)
      this.hint.classList.toggle('wc-partial-start', partialStart)
      if (partialStart) {
        setText(this.hint, 'Partial start · Waiting for the opening price.')
      } else if (waiting) {
        setText(this.hint, this.state.minuteFrontierMs !== null
          ? 'Minute history has no second-level evidence. Choose 1m or longer to view it.'
          : 'Waiting for observed seconds.')
      } else if (this.state.canMagnify) {
        setText(this.hint, 'Hold a closed ' + duration(this.state.timeframeMs) + ' candle or press M to magnify it. Select one to inspect it.')
      } else if (this.recording) {
        setText(this.hint, this.state.receiptTime ? 'Select a candle to inspect quote arrivals.'
          : 'Select a candle to inspect its prices and coverage.')
      } else if (this.state.receiptTime) {
        setText(this.hint, 'Select a candle to inspect quote arrivals. Choose 1m or longer to compare provider levels.')
      } else if (history) {
        setText(this.hint, 'Historical minutes have no second-level evidence.')
      } else if (this.quotes) {
        const { liveFirstMs, frontierMs, timeframeMs } = this.state
        const hasClosed = liveFirstMs !== null && frontierMs !== null &&
          Math.floor(liveFirstMs / timeframeMs) < Math.floor(frontierMs / timeframeMs)
        setText(this.hint, hasClosed
          ? 'Select a closed live candle to compare price levels.'
          : 'Select a ' + duration(timeframeMs) + ' live candle once it closes to compare levels.')
      } else setText(this.hint, 'Select a candle or gap to inspect it.')
      if (this.detail) {
        if (this.sheet.contains(this.sheet.ownerDocument.activeElement)) {
          this.host.parentElement?.querySelector('canvas')?.focus({ preventScroll: true })
        }
        this.dispose()
        this.sheet.hidden = true
        this.list.replaceChildren()
      }
      return
    }
    if (this.recording && this.quotes) {
      // The bounds above follow hover. Only repeat the selected interval
      // when the user is previewing a different candle.
      const qualifier = hover || !selected
        ? zone.interval(detail.startMs, detail.endMs, this.state.displayFrontierMs ?? undefined) : ''
      setText(this.interval, qualifier)
      setHidden(this.interval, !qualifier)
    }
    this.pin.disabled = !detail.seen && !this.state.canPin
    const { baseMs: base, tickSize: tick } = this.state.series!
    if (!detail.seen || !this.detail?.seen) this.asSeen = false
    if (detail.startMs !== this.detail?.startMs || detail.endMs !== this.detail?.endMs) {
      this.focusMs = null
      this.eventLimit = initialEvents
    }
    const source = this.asSeen && detail.seen ? detail.seen : detail.now
    if (zoneChanged || this.source !== source || detail !== this.detail ||
      this.asSeen !== (this.seen.getAttribute('aria-pressed') === 'true')) {
      this.sheet.hidden = false
      this.updateText(detail, source, base, tick)
      this.dirty = true
    }
    this.detail = detail
    this.source = source
    const hideStrip = this.singleSlot && this.focusMs === null
    if (this.strip.hidden !== hideStrip) {
      this.strip.hidden = hideStrip
      if (hideStrip) this.strip.width = this.strip.height = 0
    }
    const rect = this.strip.getBoundingClientRect()
    if (!this.dirty && this.width === rect.width && this.height === rect.height && dpr === this.ratio) return
    this.width = rect.width
    this.height = rect.height
    this.ratio = dpr
    this.dirty = false
    this.focus.hidden = this.focusMs === null
    setText(this.focused, this.focusMs !== null ? 'Focused on ' + zone.clock(this.focusMs, true, base % 1000 !== 0) + ' ' + zone.label : '')
    setText(this.extra, this.listItems.find(item => item.time === this.focusMs && item.extra)?.extra ?? '')
    for (const btn of this.list.querySelectorAll<HTMLButtonElement>('[data-event-ms]')) pressed(btn, Number(btn.dataset.eventMs) === this.focusMs)
    if (!hideStrip) drawStrip(this.strip, dpr, detail, source, base, tick, this.focusMs, zone, !!this.levelPanel)
  }

  dispose(): void {
    this.detail = this.source = null
    this.displayedLevels = null
    this.listItems = []
    this.focusMs = null
    this.asSeen = false
    this.strip.width = this.strip.height = 0
  }
}
