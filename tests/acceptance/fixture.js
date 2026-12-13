// This driver stays in a browser module. Playwright retains a handle to its
// methods, never a global chart or an array of market data.
import { init } from '../../dist/chart.js'
import { createReplay } from '../fixtures/history.mjs'
import { FOCUS, MINUTE, SECOND, SERIES, TIE, correction, minute } from '../fixtures/minutes.mjs'

const BREAKOUT_START = FOCUS - 42 * MINUTE

function minuteBars(slots) {
  const bars = []
  for (let i = 0; i < slots.length; i += MINUTE / SECOND) {
    const minute = slots.slice(i, i + MINUTE / SECOND)
    bars.push({ startMs: minute[0].startMs, open: minute[0].open, close: minute.at(-1).close,
      high: Math.max(...minute.map(slot => slot.high)), low: Math.min(...minute.map(slot => slot.low)) })
  }
  return bars
}

export async function mountBreakout() {
  const replay = createReplay().snapshot()
  const pinStart = BREAKOUT_START - 2 * MINUTE
  const slots = replay.slots.filter(slot => slot.startMs >= pinStart)
  const bars = minuteBars(slots)
  let metrics
  const chart = init(document.querySelector('main'), { timeframeMs: 15 * MINUTE, onDraw(m) { metrics = m } })
  const input = chart.setSeries(SERIES)
  // Keep seconds for the separate candle pin. The range and its predecessor
  // use only the published minute equivalents of the original replay.
  const snapshot = { ...replay, fromMs: pinStart, closedBeforeMs: pinStart + MINUTE, slots: slots.slice(0, MINUTE / SECOND) }
  const history = { symbol: SERIES.symbol, bars, stale: false }
  if (!input.setMinutes(history) || !input.setHistory(snapshot)) throw new Error('Breakout fixture rejected')
  chart.setTimeframe(MINUTE)
  chart.inspect(pinStart, 101, 99)
  async function read() {
    await frame()
    await frame()
    return { ...metrics }
  }
  await read()
  return {
    read,
    async measure() { chart.setRange(BREAKOUT_START, replay.closedBeforeMs); return read() },
    getEntryTiming() { return chart.getEntryTiming() },
    async setEntryTiming(upper, lower) { chart.setEntryTiming(upper, lower); return read() },
    async clearEntryTiming() { chart.clearEntryTiming(); return read() },
    async replaceTimingSeries() {
      const symbol = 'FRACTIONAL'
      const baseMs = 2_500
      const fromMs = BREAKOUT_START
      const closedBeforeMs = fromMs + MINUTE
      const slots = Array.from({ length: MINUTE / baseMs }, (_, i) => ({
        startMs: fromMs + i * baseMs, open: 100, high: i === 1 ? 101 : 100, low: 100, close: 100, volume: 1,
      }))
      const next = chart.setSeries({ symbol, baseMs, tickSize: 0.25 })
      if (!next.setHistory({ symbol, epoch: 'fractional', seq: 0, fromMs, closedBeforeMs, slots })) {
        throw new Error('Fractional timing fixture rejected')
      }
      chart.setRange(fromMs, closedBeforeMs)
      chart.setEntryTiming(101, 99)
      return read()
    },
    async raiseContextHigh() {
      // Outside the range so the replay outcomes stay the same. This makes
      // the top of the padded price scale round up to a tick outside it.
      const accepted = input.setMinutes({ ...history, bars: bars.map(bar =>
        bar.startMs === BREAKOUT_START - MINUTE ? { ...bar, high: 101.42 } : bar) })
      return { accepted, metrics: await read() }
    },
    async removeMinute(startMs) {
      const accepted = input.setMinutes({ ...history, bars: bars.filter(bar => bar.startMs !== startMs) })
      return { accepted, metrics: await read() }
    },
    async rejectRecovery() {
      input.disconnected()
      const next = chart.setSeries(SERIES)
      const accepted = next.setHistory({ ...snapshot, fromMs: snapshot.slots[1].startMs, slots: snapshot.slots.slice(1) })
      return { accepted, metrics: await read() }
    },
  }
}

const frame = () => new Promise(resolve => requestAnimationFrame(resolve))

// The backfill is in the same provider minute but outside the five-second pin.
export function mountPartialPin() {
  const chart = init(document.querySelector('main'), { timeframeMs: 5 * SECOND, quoteStream: true })
  const input = chart.setSeries(SERIES)
  const cursor = { symbol: SERIES.symbol, epoch: 'partial', closedBeforeMs: FOCUS + MINUTE }
  const slots = minute().map(({ startMs }) => ({ startMs, missing: true }))
  const bar = { open: 100, high: 100, low: 100, close: 100, volume: 1 }
  const startMs = FOCUS + 25 * SECOND
  slots[25] = { ...bar, startMs, high: 102, partialStart: true }
  if (!input.setHistory({ ...cursor, fromMs: FOCUS, seq: 1, slots })) throw new Error('Partial pin fixture rejected')
  chart.inspect(startMs, 101, 99)
  chart.pin()
  return () => input.push({ ...cursor, seq: 2, slot: { ...bar, startMs: FOCUS } })
}

export async function mountMagnifier() {
  const replay = createReplay().snapshot()
  const pinStart = BREAKOUT_START - MINUTE
  const endOfSeconds = BREAKOUT_START + MINUTE
  const history = { symbol: SERIES.symbol, bars: minuteBars(replay.slots), stale: false }
  // Keep the pin's seconds and a single minute of recorded evidence inside
  // the range. Published minutes own the remaining prices.
  const snapshot = { ...replay, fromMs: pinStart, closedBeforeMs: endOfSeconds,
    slots: replay.slots.filter(slot => slot.startMs >= pinStart && slot.startMs < endOfSeconds)
      .map(slot => slot.startMs === BREAKOUT_START + 5 * SECOND ? { startMs: slot.startMs, missing: true } : slot) }
  let metrics
  const chart = init(document.querySelector('main'), { timeframeMs: MINUTE, quoteStream: true, onDraw(m) { metrics = m } })
  const input = chart.setSeries(SERIES)
  if (!input.setMinutes(history) || !input.setHistory(snapshot)) throw new Error('Magnifier fixture rejected')
  chart.inspect(pinStart, 99.25, 98.9)
  chart.pin()
  chart.setTimeframe(15 * MINUTE)
  chart.setRange(BREAKOUT_START, replay.closedBeforeMs)
  chart.setBreakout(100.60)
  async function read() {
    await frame()
    await frame()
    return { ...metrics }
  }
  await read()
  return {
    read,
    async removeMinute(startMs) {
      const accepted = input.setMinutes({ ...history, bars: history.bars.filter(bar => bar.startMs !== startMs) })
      return { accepted, metrics: await read() }
    },
    async previewAt(timestampMs) {
      const accepted = input.previewQuote({ timestampMs, price: 100.20 })
      return { accepted, metrics: await read() }
    },
  }
}

// Observe the real Canvas calls on these two surfaces only. Retain one frame's
// labels and marker geometry. No changes to chart code or production globals.
export function observeInk() {
  const surfaces = ['main', 'strip'].map(name => {
    const canvas = document.querySelector('.wc-' + name)
    const ctx = canvas.getContext('2d')
    let ink
    for (const key of ['clearRect', 'fillText', 'arc', 'strokeRect']) {
      const method = ctx[key]
      ctx[key] = function (...args) {
        if (key === 'clearRect') ink = { labels: [], dots: [], focus: [] }
        if (key === 'fillText') {
          const [text, x, y] = args
          const width = ctx.measureText(text).width
          const left = x - width * ({ left: 0, right: 1, center: .5 }[ctx.textAlign] ?? 0)
          ink.labels.push({ text, x, y, left, right: left + width })
        }
        if (key === 'arc') ink.dots.push(args.slice(0, 2))
        if (key === 'strokeRect') ink.focus.push(args)
        return method.apply(this, args)
      }
    }
    return () => ink
  })
  return () => ({ main: surfaces[0](), strip: surfaces[1]() })
}

function history(kind) {
  const dense = ['adjacent', 'correction', 'gap'].includes(kind)
  const timeframeMs = dense ? 15 * MINUTE : MINUTE
  const start = dense ? Math.floor(FOCUS / timeframeMs) * timeframeMs : FOCUS
  const fromMs = start - (dense ? 13 : 110) * timeframeMs
  const closedBeforeMs = start + timeframeMs
  const slots = []
  for (let startMs = fromMs; startMs < start; startMs += SECOND) {
    if (kind === 'flat') {
      if (startMs >= start - 4 * MINUTE && startMs < start - 3 * MINUTE) slots.push({ startMs, missing: true })
      else if (startMs >= start - 2 * MINUTE && startMs < start - MINUTE) slots.push({ startMs, empty: true })
      else slots.push({ startMs, open: 100, high: 100, low: 100, close: 100, volume: 1 })
    } else {
      const n = (startMs - fromMs) / SECOND
      const price = i => Math.round(10_000 + 67 * Math.sin(i / 360) + 29 * Math.cos(i / 70)) / 100
      const open = price(n), close = price(n + 1)
      slots.push({ startMs, open, high: +(Math.max(open, close) + .04).toFixed(2),
        low: +(Math.min(open, close) - .04).toFixed(2), close, volume: 1 })
    }
  }
  if (kind === 'drawdown') {
    const prices = [100, 120, 90, 115, 120]
    const from = start - 4 * MINUTE
    slots.splice(-4 * MINUTE / SECOND)
    for (let startMs = from; startMs < closedBeforeMs; startMs += SECOND) {
      const price = prices[Math.floor((startMs - from) / MINUTE)]
      const high = startMs === start - 3 * MINUTE ? 125 : startMs === start ? 124
        : startMs === start - MINUTE - SECOND ? 98 : price
      slots.push({ startMs, open: price, high, low: price, close: price, volume: 1 })
    }
  } else if (dense) {
    for (let i = 0; i < 900; i++) {
      const startMs = start + i * SECOND
      if (kind === 'gap' && i === 449) slots.push({ startMs, missing: true })
      else slots.push({ startMs, open: 100, high: i === 451 ? 101.4 : 100.2,
        low: i === (kind === 'adjacent' ? 452 : 696) ? 98.6 : 99.8, close: 100, volume: 1 })
    }
  } else if (kind === 'flat') {
    for (let startMs = start; startMs < closedBeforeMs; startMs += SECOND) {
      slots.push({ startMs, open: 100, high: 100, low: 100, close: 100, volume: 1 })
    }
  } else {
    slots.splice(-60, 60, ...minute(TIE))
    slots.push(...minute())
  }
  return { start, timeframeMs, snapshot: { symbol: SERIES.symbol, epoch: 'a', seq: 0, fromMs, closedBeforeMs, slots } }
}

export async function mount(kind) {
  const host = document.querySelector('main')
  const stream = kind === 'range' ? createReplay() : undefined
  const { start, timeframeMs, snapshot } = stream
    ? { start: FOCUS, timeframeMs: MINUTE, snapshot: stream.snapshot() }
    : history(kind)
  let metrics, draws = 0, seq = 0, frontier = snapshot.closedBeforeMs
  let last, resyncs = 0
  const chart = init(host, {
    timeframeMs, onDraw(m) { metrics = m; draws++ },
    onResync() {
      if (!stream) throw new Error('Fixture unexpectedly went stale')
      resyncs++
    },
  })
  const ink = observeInk()
  let input = chart.setSeries(SERIES)
  if (!input.setHistory(snapshot)) throw new Error('Fixture rejected')
  const initial = kind === 'drawdown' ? chart.inspect(start, 121, 119) : chart.inspect(start, 101, 99)
  if (kind === 'correction') chart.pin()
  function push(slot) {
    last = { symbol: SERIES.symbol, epoch: 'a', seq: ++seq, closedBeforeMs: frontier, slot }
    input.push(last)
  }
  async function read() {
    await frame()
    await frame()
    return { ...metrics, draws }
  }
  await read()
  return {
    initial, ink, read,
    async inspect(startMs) { const result = chart.inspect(startMs, 101, 99); await read(); return result },
    async disconnect() { input.disconnected(); return read() },
    reviseOffline() { stream.revise() },
    async recover(keepLast) {
      const snapshot = stream.snapshot()
      if (keepLast !== undefined) {
        snapshot.slots = snapshot.slots.slice(-keepLast)
        snapshot.fromMs = snapshot.slots[0].startMs
      }
      input = chart.setSeries(SERIES)
      const accepted = input.setHistory(snapshot)
      return { accepted, slots: snapshot.slots.length, resyncs, metrics: await read() }
    },
    async measure(startMs, endMs) { chart.setRange(startMs, endMs); return read() },
    async advance(n) {
      for (let i = 0; i < n; i++) {
        if (stream) {
          input.push(stream.advance())
          continue
        }
        const startMs = frontier
        frontier += SECOND
        push({ startMs, open: 100, high: 100.2, low: 99.8, close: 100, volume: 1 })
      }
      return read()
    },
    async revise() {
      if (stream) input.push(stream.revise())
      else if (kind === 'correction') {
        // Change the price domain as well as the answer. Independent scaling
        // would cause the 101/99 guide positions to move between versions.
        push({ startMs: start + 449 * SECOND, open: 100, high: 100.2, low: 96.25, close: 100, volume: 1 })
      } else push(correction())
      return read()
    },
    async correctRangeHigh() {
      push({ startMs: start - 3 * MINUTE, open: 120, high: 120, low: 120, close: 120, volume: 1 })
      return read()
    },
    async correctTrough(close) {
      push({ startMs: start - MINUTE - SECOND, open: 90, high: 98, low: 90, close, volume: 1 })
      return read()
    },
    async duplicate() { input.push(last); return read() },
    async expire() {
      frontier += 86_400_000
      push({ startMs: frontier - SECOND, open: 100, high: 100.2, low: 99.8, close: 100, volume: 1 })
      return read()
    },
    async collapse(hidden) {
      host.classList.toggle('collapsed', hidden)
      chart.resize()
      return read()
    },
    async replace() { chart.setSeries({ ...SERIES, symbol: 'NEXT' }); return read() },
  }
}
