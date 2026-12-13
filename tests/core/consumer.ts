// Compile an actual consumer against the published package entry and declarations.
import { init, type BreakoutAttempt, type BreakoutDirection, type BreakoutSummary, type Chart, type ChartWithBreakout,
  type ChartWithEntryTiming, type ChartWithMinutes, type ChartWithRange, type ChartWithQuotes,
  type EntryTimingCell, type EntryTimingSummary, type Input, type Quote, type QuoteInput,
  type RangeSummary, type SeriesInput } from 'which-came-first'

const host = document.createElement('div')
const chart = init(host, {
  timeframeMs: 60_000,
  onStatus(status) {
    const state: 'loading' | 'live' | 'stale' | 'unverified' = status.state
    if (status.newGap && state === 'live') host.dataset.gap = String(status.newGap[0])
  },
  onRangeChange(summary, reason) {
    if (summary?.drawdown) host.dataset.loss = String(summary.drawdown.ratio)
    if (reason === 'expired') host.dataset.range = 'expired'
  },
  onResync() {},
  onDestroy() {},
})
const input = chart.setSeries({ symbol: 'DEMO', baseMs: 1_000, tickSize: 0.01 })
const minutesAccepted: boolean = input.setMinutes({ symbol: 'DEMO', stale: false, bars: [
  { startMs: -60_000, open: 100, high: 100, low: 100, close: 100 },
] })
const legacyInput: Input = { setHistory: input.setHistory, push: input.push, disconnected: input.disconnected }
const legacySeriesInput: SeriesInput = {
  ...legacyInput, setMinutes: input.setMinutes, setMinutePage: input.setMinutePage,
}
const legacyChart: Chart = { ...chart, setSeries: () => legacyInput }
const existingChart: Chart = chart
const withMinutes: ChartWithMinutes = chart
const withRange: ChartWithRange = chart
const withBreakout: ChartWithBreakout = chart
const withTiming: ChartWithEntryTiming = chart
if (minutesAccepted) {
  withMinutes.resize()
  withRange.setRange(-60_000, 0)
  const summary: RangeSummary | null = chart.getRange()
  if (summary) host.dataset.range = String(summary.coverage.priced)
  const direction: BreakoutDirection = 'down'
  withBreakout.setBreakout(100, direction)
  const result: BreakoutSummary | null = chart.getBreakout()
  const first: BreakoutAttempt | undefined = result?.attempts[0]
  if (first) host.dataset.outcome = first.outcome
  withTiming.setEntryTiming(101, 99)
  const timing: EntryTimingSummary | null = chart.getEntryTiming()
  const start: EntryTimingCell | undefined = timing?.cells[0]
  if (start) host.dataset.timing = start.outcome + ' ' + start.reason
  chart.clearEntryTiming()
  chart.clearBreakout()
  legacyChart.resize()
  existingChart.goLive()
}
const cursor = { symbol: 'DEMO', epoch: 'A', seq: 0, closedBeforeMs: 1_000 }
const accepted: boolean = input.setHistory({ ...cursor, fromMs: 0, slots: [
  { startMs: 0, open: 100, high: 100, low: 100, close: 100, volume: 1 },
] })
if (accepted) {
  input.push({ ...cursor, seq: 1, closedBeforeMs: 60_000, slot: { startMs: 59_000, empty: true } })
  const answer = chart.inspect(0, 101, 99)
  if (answer.first === 'unknown') host.textContent = answer.reason
  if (typeof answer.upper === 'object') host.dataset.time = String(answer.upper.observedMs)
  chart.pin()
  chart.setTimeframe(300_000)
  chart.clearPin()
  chart.clearRange()
  chart.goLive()
  chart.resize()
}
input.disconnected()
chart.destroy()

const quotes: ChartWithQuotes = init(host, {
  timeframeMs: 1_000, quoteStream: true,
  onDraw(metrics) {
    if (metrics.receiptTime) host.dataset.basis = 'arrival'
  },
})
const stream: QuoteInput = quotes.setSeries({ symbol: 'BTC/USD', baseMs: 1_000, tickSize: .01 })
const preview: Quote = { timestampMs: 1000, price: 100, receivedMs: 1520 }
const displayed: boolean = stream.previewQuote(preview)
if (displayed) quotes.goLive()
quotes.destroy()
