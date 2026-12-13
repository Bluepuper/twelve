import { ChartState, DURATIONS } from './core/index.js'
import type { ChartOptions, ChartWithEntryTiming, Series, Status } from './core/index.js'
import { button, duration, el, precision, pressed, price, setText } from './browser/format.js'
import { ChartTime } from './browser/time.js'
import { timeZonePicker } from './browser/timezone.js'
import { Plot, type Reading } from './browser/plot.js'
import { Gestures } from './browser/gestures.js'
import { Inspector } from './browser/inspector.js'
import { Magnifier } from './browser/magnifier.js'
import { RangePanel } from './browser/range.js'
import { RangeExplorer } from './browser/range-explorer.js'

export type { Bar, BreakoutAttempt, BreakoutDirection, BreakoutSummary, CandleChange, CandleSummary, ChangeValue,
  Chart, ChartOptions, ChartWithBreakout, ChartWithEntryTiming, ChartWithMinutes, ChartWithQuotes,
  ChartWithRange, Coverage, Cursor, Drawdown, DrawMetrics, EntryTimingCell, EntryTimingSummary,
  Hit, Input, Inspection, MinuteBar, MinuteHistory, MinutePage,
  Mutation, PageResult, PricePoint, Quote, QuoteInput, RangeGap, RangeReason, RangeSummary, Series, SeriesInput, Slot, Snapshot, Status,
  UtcOffset, VolumeSummary } from './core/index.js'
export { formatTimestamp, utcOffsetLabel } from './browser/time.js'

/** Mount one autonomous chart. The host owns transport and includes chart.css once. */
export function init(host: HTMLElement, options: ChartOptions): ChartWithEntryTiming {
  const win = host.ownerDocument.defaultView!
  const controller = new win.AbortController()
  const { signal } = controller
  let frame: number | null = null
  let destroyed = false
  let mainDirty = false
  function requestExplorer(): void {
    if (!destroyed && frame === null) frame = win.requestAnimationFrame(draw)
  }
  function request(): void {
    mainDirty = true
    requestExplorer()
  }
  const quotes = options.quoteStream === true
  const statusFor = (state: Status['state']) => quotes && state === 'live' ? 'unverified' : state
  const state = new ChartState({
    ...options,
    onStatus(status) { options.onStatus?.({ ...status, state: statusFor(status.state) }) },
    onPinCleared(reason) {
      selectionLost('Pin', reason)
      options.onPinCleared?.(reason)
    },
    onRangeChange(summary, reason) {
      root.dataset.range = String(!!summary)
      if (reason === 'series' || reason === 'expired') selectionLost('Range', reason)
      options.onRangeChange?.(summary, reason)
    },
  }, area => area === 'entry' ? explorer.invalidate() : request())
  const root = el(host, 'div', 'wc-chart')
  if (quotes) root.classList.add('wc-quotes')
  root.setAttribute('role', 'region')
  root.setAttribute('aria-label', 'Price chart and evidence')
  const stage = el(root, 'div', 'wc-stage')
  const column = el(stage, 'div', 'wc-plot-column')
  const primary = el(column, 'div', 'wc-primary')
  const toolbar = el(primary, 'div', 'wc-toolbar')
  const symbol = el(toolbar, 'strong', 'wc-symbol')
  const frames = el(toolbar, 'div', 'wc-segment')
  frames.setAttribute('role', 'group')
  frames.setAttribute('aria-label', 'Timeframe')
  const periods = [60_000, 300_000, 900_000].map(ms => {
    const b = button(frames, 'timeframe', duration(ms))
    b.dataset.timeframe = String(ms)
    b.addEventListener('click', () => setTimeframe(ms), { signal })
    return { b, ms }
  })
  const menuHost = quotes ? el(frames, 'div', 'wc-timeframe-control') : frames
  const more = el(menuHost, 'select', 'wc-timeframe-menu')
  more.setAttribute('aria-label', 'More timeframes')
  const menuValue = quotes ? el(menuHost, 'span', 'wc-timeframe-value', 'More') : undefined
  if (menuValue) menuValue.setAttribute('aria-hidden', 'true')
  else {
    const placeholder = el(more, 'option', '', 'More')
    placeholder.value = ''
    placeholder.disabled = placeholder.hidden = true
  }
  const groups = quotes ? [
    { label: 'Historical + live', durations: DURATIONS.filter(ms => ms >= 60_000) },
    { label: 'Live only', durations: DURATIONS.filter(ms => ms < 60_000) },
  ] : [{ label: '', durations: DURATIONS.filter(ms => !periods.some(period => period.ms === ms)) }]
  const menuPeriods = groups.flatMap(({ label, durations }) => {
    const parent = label ? el(more, 'optgroup') : more
    if (label) parent.setAttribute('label', label)
    return durations.map(ms => {
      const option = el(parent, 'option', '', duration(ms))
      option.value = String(ms)
      return { option, ms }
    })
  })
  let renderedTimeframe: number | undefined
  let renderedBase: number | undefined
  more.addEventListener('change', () => setTimeframe(Number(more.value)), { signal })
  updateTimeframes()
  const reading = el(toolbar, 'div', 'wc-reading')
  const time = el(reading, 'span', 'wc-time')
  const names = ['Open', 'High', 'Low', 'Close', quotes ? 'Quotes' : 'Volume']
  const values = ['O', 'H', 'L', 'C', quotes ? 'Quotes' : 'V'].map((key, i) => {
    const item = el(reading, 'span')
    const abbrev = el(item, 'span', '', key)
    abbrev.setAttribute('aria-label', names[i])
    return el(item, 'b')
  })
  const quality = el(reading, 'span', 'wc-quality')
  const pointerPrice = el(reading, 'span', 'wc-price wc-sr')
  const main = el(primary, 'canvas', 'wc-main')
  main.tabIndex = 0
  main.setAttribute('role', 'application')
  main.setAttribute('aria-label', 'Candlestick chart. Use arrows to explore, Enter to inspect, M to magnify a closed 5m or 15m candle, plus or minus to zoom, Page Up or Down to pan and End to go live.')
  const picker = timeZonePicker(primary, options, signal, request)
  const utc = new ChartTime()
  const keyboardReading = el(primary, 'div', 'wc-sr')
  keyboardReading.setAttribute('role', 'status')
  keyboardReading.setAttribute('aria-atomic', 'true')
  const notice = el(root, 'div', 'wc-pin-notice wc-range-notice')
  notice.setAttribute('role', 'status')
  function announce(value: string): void { setText(notice, value) }
  function selectionLost(item: string, reason: 'series' | 'expired'): void {
    const why = reason === 'expired' ? 'history expired.' : 'the series changed.'
    const both = notice.textContent?.endsWith(why) && !notice.textContent.startsWith(item)
    announce((both ? 'Pin and range' : item) + ' removed because ' + why)
  }

  const plot = new Plot(main, picker.control, quotes)
  const inspector = new Inspector(root, state, signal, request, quotes, options.showLevelComparison)
  const magnifier = new Magnifier(root, main, inspector.magnify, state, quotes, signal, request)
  const gestures = new Gestures(plot, state, magnifier, signal, request, select, announce)
  const explorer = new RangeExplorer(column, state, signal, requestExplorer)
  const ranges = new RangePanel(stage, toolbar, state, gestures, signal, clearRange, announce, explorer.host)
  const live = button(toolbar, 'go-live', 'Go live')
  live.addEventListener('click', goLive, { signal })
  // The canvas observes its actual size. Host height also changes when
  // evidence appears below it, which should not trigger a second paint.
  let hostVisible = true
  const observer = new win.ResizeObserver(entries => {
    for (const entry of entries) {
      if (entry.target === main) request()
      else if (entry.target === explorer.canvas) explorer.resize()
      else {
        const visible = entry.contentRect.width > 0 && entry.contentRect.height > 0
        if (visible !== hostVisible) request()
        hostVisible = visible
      }
    }
  })
  observer.observe(host)
  observer.observe(main)
  observer.observe(explorer.canvas)
  win.addEventListener('resize', request, { signal })
  let ratio: MediaQueryList | undefined
  function watchRatio(): void {
    ratio?.removeEventListener('change', watchRatio)
    ratio = win.matchMedia('(resolution: ' + win.devicePixelRatio + 'dppx)')
    ratio.addEventListener('change', watchRatio, { once: true, signal })
    request()
  }
  watchRatio()

  function setTimeframe(ms: number): void {
    if (destroyed || ms === state.timeframeMs) return
    state.setTimeframe(ms)
    updateTimeframes()
    gestures.reset()
    announce('')
  }

  function updateTimeframes(): void {
    const tf = state.timeframeMs
    const base = state.series?.baseMs
    if (tf === renderedTimeframe && base === renderedBase) return
    renderedTimeframe = tf
    renderedBase = base
    for (const { b, ms } of periods) {
      pressed(b, ms === tf)
      b.disabled = base !== undefined && ms % base !== 0
    }
    for (const { option, ms } of menuPeriods) option.disabled = base !== undefined && ms % base !== 0
    more.disabled = menuPeriods.every(({ option }) => option.disabled)
    const active = menuPeriods.find(({ ms }) => ms === tf)
    more.value = active?.option.value ?? ''
    const extra = !!active && !periods.some(period => period.ms === tf)
    if (menuValue) {
      setText(menuValue, extra ? duration(tf) : 'More')
      menuValue.classList.toggle('wc-selected', extra)
    } else more.classList.toggle('wc-selected', extra)
  }

  function goLive(): void {
    gestures.reset()
    ranges.resetLocation()
    state.goLive()
  }

  function clearRange(): void {
    if (destroyed) return
    gestures.setRangeMode(false)
    state.clearRange()
    announce('')
  }

  function setSeries(series: Series) {
    const previous = state.series
    const different = previous?.symbol !== series.symbol || previous.baseMs !== series.baseMs || previous.tickSize !== series.tickSize
    const input = state.setSeries(series)
    if (different && !destroyed) {
      magnifier.dispose()
      updateTimeframes()
      gestures.setRangeMode(false)
      gestures.reset()
      plot.reset()
      const width = host.getBoundingClientRect().width
      state.fit(width === 0 ? 48 : Math.max(12, Math.min(60, Math.round((width - 65) / 20))))
    }
    return input
  }

  function select(start: number): void {
    ranges.resetLocation()
    const current = state.detail
    if (current?.seen) {
      if (magnifier.offerPinned(start)) {
        announce('')
        return
      }
      announce(start >= current.startMs && start < current.endMs ? '' : 'Release the pin to inspect another candle.')
      return
    }
    const b = state.bucket(start)
    if (!b?.bar || b.history || b.state === 'forming' || state.receiptTime) {
      if (b) state.selectCandle(start)
      else state.clearSelection()
      announce(!b?.bar ? 'There are no observed prices here.' : '')
      return
    }
    const { tickSize: tick } = state.series!
    const { open } = b.bar
    // Fit the initial levels to the observed range on a quote feed. A fixed
    // percentage can hide all of the variation within a short interval.
    const spread = quotes ? (b.bar.high - b.bar.low) / 3 : Math.abs(open) * .01
    const offset = Math.max(1, Math.round(spread / tick)) * tick
    const rounded = (v: number) => Number(v.toFixed(Math.min(precision(tick), 100)))
    const retain = current && current.lower < open && open < current.upper
    try {
      state.inspect(start, retain ? current.upper : rounded(open + offset), retain ? current.lower : rounded(open - offset))
      announce('')
    } catch (err) {
      if (!(err instanceof RangeError)) throw err
      announce(err.message)
    }
  }

  function updateReading(info: Reading | undefined, tick: number, zone: ChartTime): void {
    // Reserve the readout's rows while loading and when panned into a gap.
    // The canvas stays at the same position when the first prices arrive.
    reading.classList.toggle('wc-no-reading', !info)
    if (!info) {
      setText(keyboardReading, '')
      return
    }
    const date = quotes && zone.earlierDay(info.timeMs, state.displayFrontierMs!) ? zone.dayLabel(info.timeMs) + ' ' : ''
    setText(time, date + zone.clock(info.timeMs, (info.durationMs ?? state.timeframeMs) < 60_000) + ' ' + zone.label)
    setText(quality, info.status)
    quality.classList.toggle('wc-neutral', quotes && !['Incomplete', 'Stale history', 'Partial start'].includes(info.status))
    const context = info.partialStart ? 'Opening price unavailable in these quotes.'
      : info.history ? [info.coverage, 'No second-level evidence in published OHLC'].filter(Boolean).join(' · ') : ''
    if (quality.title !== context) quality.title = context
    setText(pointerPrice, info.pointerPrice ? 'Pointer ' + info.pointerPrice : '')
    const b = info.bar
    const numbers = b ? [b.open, b.high, b.low, b.close, b.volume] : []
    for (let i = 0; i < values.length; i++) {
      const label = !b || (i === 0 && info.partialStart) || (i === 4 && info.history) ? '–'
        : i === 4 ? String(numbers[i]) : price(numbers[i], tick)
      setText(values[i], label)
    }
    // Announce deliberate keyboard steps without narrating every pointer or stream update.
    const keyboard = gestures.mark && 'timeMs' in gestures.mark
    setText(keyboardReading, keyboard ? [time.textContent, info.status, context,
      ...values.map((node, i) => names[i] + ' ' + node.textContent),
    ].filter(Boolean).join(', ') : '')
  }

  function draw(): void {
    frame = null
    if (destroyed) return
    const dpr = win.devicePixelRatio || 1
    if (!mainDirty) {
      explorer.render(dpr)
      return
    }
    mainDirty = false
    const zone = picker.read()
    if (destroyed) return // The host can unmount in onUtcOffsetChange.
    const startTime = win.performance.now()
    const bounds = host.getBoundingClientRect()
    if (bounds.width <= 0 || bounds.height <= 0) {
      plot.reset()
      gestures.reset()
      return
    }
    const series = state.series
    const tf = state.timeframeMs
    updateTimeframes()
    const detail = state.detail
    // The selected locator belongs to the current summary. Refresh it before
    // painting so corrected or removed points never lag by a frame.
    ranges.render(zone)
    explorer.render(dpr)
    const rangeMode = gestures.rangeMode
    const previewMs = gestures.previewMs
    const guide = previewMs !== null ? { timeMs: previewMs } : ranges.location
    const visible = plot.draw(state, dpr, zone, rangeMode ? null : gestures.mark, gestures.active, guide)
    if (!visible) return
    const following = state.viewport.following
    const liveState = statusFor(state.status.state)
    setText(symbol, series?.symbol ?? '—')
    if (rangeMode) {
      const step = state.rangeDraftMs === null ? 'First boundary' : 'Second boundary'
      setText(keyboardReading, step + (previewMs === null ? '' : ', ' + zone.clock(previewMs) + ' ' + zone.label) +
        '. Arrows step one minute. Enter selects. Escape cancels.')
    } else updateReading(visible.info, series?.tickSize ?? .01, zone)
    pressed(live, following)
    const candle = state.candle
    for (const [key, value] of Object.entries({
      timeframeMs: String(tf), following: String(following), pinned: String(!!detail?.seen),
      minute: candle ? utc.clock(candle.startMs, candle.endMs - candle.startMs < 60_000) : '', status: liveState,
      range: String(!!state.range), rangeMode: String(rangeMode),
      rangeStartMs: String(state.range?.startMs ?? ''), rangeEndMs: String(state.range?.endMs ?? ''),
    })) {
      if (root.dataset[key] !== value) root.dataset[key] = value
    }
    const hovered = !rangeMode && gestures.mark && visible.info ? visible.info.timeMs : undefined
    inspector.render(dpr, zone, hovered, visible.info?.history, visible.partialStart)
    magnifier.render(dpr)
    options.onDraw?.({
      ...visible.metrics, timeframeMs: tf, frontierMs: state.frontierMs, receiptTime: state.receiptTime,
      dpr, startTime, endTime: win.performance.now(),
    })
  }

  return chartHandle(state, {
    setSeries, setTimeframe, clearRange, goLive, resize: request, gestures, announce,
    destroy() {
      destroyed = true
      if (frame !== null) win.cancelAnimationFrame(frame)
      try { state.destroy() }
      finally {
        controller.abort()
        observer.disconnect()
        gestures.reset()
        explorer.dispose()
        magnifier.dispose()
        inspector.dispose()
        main.width = main.height = 0
        root.remove()
      }
    },
  })
}

type MountedView = Pick<ChartWithEntryTiming, 'setSeries' | 'setTimeframe' | 'clearRange' | 'goLive' | 'resize' | 'destroy'> &
  { gestures: Gestures, announce(message: string): void }

// Keep host-held methods outside init's closure. Once detached, even a saved
// resize callback can release the DOM, canvases and original host callbacks.
function chartHandle(state: ChartState, view: MountedView | null): ChartWithEntryTiming {
  return {
    setSeries: series => view ? view.setSeries(series) : state.setSeries(series),
    inspect(startMs, upper, lower) {
      const result = state.inspect(startMs, upper, lower)
      view?.announce('')
      view?.gestures.clearMark()
      return result
    },
    setTimeframe: ms => view?.setTimeframe(ms),
    setRange(startMs, endMs) {
      state.setRange(startMs, endMs)
      if (view?.gestures.rangeMode) view.gestures.setRangeMode(false)
      view?.announce('')
    },
    getRange: () => state.getRange(),
    clearRange: () => view?.clearRange(),
    setBreakout: (level, direction) => state.setBreakout(level, direction),
    getBreakout: () => state.getBreakout(),
    clearBreakout: () => state.clearBreakout(),
    setEntryTiming: (upper, lower) => state.setEntryTiming(upper, lower),
    getEntryTiming: () => state.getEntryTiming(),
    clearEntryTiming: () => state.clearEntryTiming(),
    pin: () => state.pin(),
    clearPin() {
      state.clearPin()
      view?.announce('')
    },
    goLive: () => view?.goLive(),
    resize: () => view?.resize(),
    destroy() {
      const mounted = view
      view = null
      mounted?.destroy()
    },
  }
}
