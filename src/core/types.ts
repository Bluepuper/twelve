// Portable contracts. UTC intervals are always half-open and prices are in
// consumer units at the boundary. Only the internal store works in ticks.
export type Series = { symbol: string, baseMs: number, tickSize: number }
export type Bar = { open: number, high: number, low: number, close: number, volume: number }
/** A relay can join after the minute opened even when the provider labels
 * its first quote with the opening second. The observed prices stay intact. */
export type Slot = { startMs: number } & ((Bar & { partialStart?: true }) | { empty: true } | { missing: true })
export type Cursor = { symbol: string, epoch: string, seq: number, closedBeforeMs: number }
export type Snapshot = Cursor & { fromMs: number, slots: readonly Slot[] }
export type Mutation = Cursor & { slot: Slot }
/** An immediate quote. The optional current-slot aggregate includes this
 * quote. A relay receipt time opts sub-minute views into receipt-time bars. */
export type Quote = {
  timestampMs: number
  price: number
  pending?: Bar & { startMs: number }
  receivedMs?: number
  /** Replay of the relay's last observation when a viewer connects. */
  cached?: true
  /** The relay began recording this provider minute after it opened. */
  partialStart?: true
}
export type MinuteBar = { startMs: number } & Omit<Bar, 'volume'>
/** Closed, distinct UTC minute bars in one 24-hour window. */
export type MinutePage = { symbol: string, bars: readonly MinuteBar[] }
export type MinuteHistory = MinutePage & { stale: boolean }
export type PageResult = 'loaded' | 'end' | 'rejected'
export type Input = {
  setHistory(snapshot: Snapshot): boolean
  /** Closed minute context. Does not close observations or synchronize the input. */
  setMinutes?(history: MinuteHistory): boolean
  /** Display only. Never closes a slot or synchronizes the connection. */
  previewQuote?(quote: Quote): boolean
  push(event: Mutation): void
  disconnected(): void
}
export type SeriesInput = Input & Required<Pick<Input, 'setMinutes'>> & {
  /** Add a day of minutes at the requested exclusive UTC boundary. */
  setMinutePage(beforeMs: number, page: MinutePage): PageResult
}
export type QuoteInput = SeriesInput & Required<Pick<Input, 'previewQuote'>>
export type Status = {
  state: 'loading' | 'live' | 'stale' | 'unverified'
  newGap?: readonly [number, number]
}
export type Hit = { observedMs: number, firstProven: boolean } | 'no-hit' | 'unknown'
export type Inspection = { upper: Hit, lower: Hit, provisionalOpen: boolean } & (
  { first: 'upper' | 'lower' | 'neither' } |
  { first: 'unknown', reason: 'same-slot' | 'missing-coverage' }
)
export type Bucket = {
  startMs: number
  bar: Bar | null
  /** Sparse quote candles have prices but lack some finer observations.
   * Incomplete quote candles lack a whole minute or have no price and a gap. */
  state: 'forming' | 'incomplete' | 'sparse' | 'complete'
  truncated: boolean
  /** The opening price comes from a mid-minute subscription. */
  partialStart?: true
  /** Minute history contributes to OHLC. The bar's volume counts live data only. */
  history?: 'only' | 'mixed'
  stale?: boolean
}
export type Evidence = {
  slots: readonly Slot[]
  bar: Bar | null
  /** Slot times whose original partial-start flag was resolved by other observations in this copy. */
  resolvedStarts?: ReadonlySet<number>
  /** The observed opening can still be missing after a published minute arrives. */
  partialStart?: true
  inspection: Inspection
  cursor: Cursor
}
export type Change = { startMs: number, before: Slot, after: Slot }
export type Detail = {
  startMs: number
  endMs: number
  upper: number
  lower: number
  originalUpper: number
  originalLower: number
  now: Evidence
  seen: Evidence | null
  changes: readonly Change[]
  /** Most recent change to observed slots since pinning, independent of
   * displayed minute history and the cumulative comparison against seen. */
  observationChange: CandleChange | null
}
export type Range = { min: number, max: number }
export type Viewport = { leftMs: number, spanMs: number, following: boolean }
export type DrawMetrics = {
  startTime: number
  endTime: number
  width: number
  height: number
  plotWidth: number
  plotHeight: number
  leftMs: number
  spanMs: number
  following: boolean
  timeframeMs: number
  visibleCount: number
  frontierMs: number | null
  /** Sub-minute candles are grouped by actual relay receipt times. */
  receiptTime?: boolean
  dpr: number
  min: number
  max: number
}
export type PricePoint = { price: number, timeMs: number }
/** Ranges and minute-or-longer candles count UTC minutes. A sub-minute
 * candle counts source slots at series.baseMs. Priced includes partial
 * minutes with prices. History and live are disjoint. */
export type Coverage = {
  expected: number
  priced: number
  missing: number
  empty: number
  partial: number
  forming: number
  expired: number
  history: number
  live: number
}
export type VolumeSummary = {
  unit: 'volume' | 'quotes'
  value: number | null
  /** Minutes contributing a known total or observed subtotal, including
   * verified zero. Always zero for sub-minute candles. */
  minutes: number
  partial: boolean
}
export type RangeGap = {
  startMs: number
  endMs: number
  kind: 'missing' | 'partial' | 'empty' | 'expired' | 'forming'
}
export type Drawdown = {
  /** Fractional change, e.g. −0.25 for a 25% decline. Times are exclusive minute ends. */
  ratio: number
  peak: PricePoint | null
  trough: PricePoint | null
  observed: boolean
  recovery: 'recovered' | 'none' | 'unknown' | 'not-needed'
  recoveryMs: number | null
  durationMs: number | null
}
export type RangeSummary = {
  startMs: number
  endMs: number
  open: number | null
  close: number | null
  returnRatio: number | null
  high: PricePoint | null
  low: PricePoint | null
  coverage: Coverage
  volume: VolumeSummary
  drawdown: Drawdown | null
  gaps: RangeGap[]
  /** At least one contributing history minute is marked stale by its provider. */
  stale: boolean
}
export type RangeReason = 'set' | 'update' | 'clear' | 'expired' | 'series'
export type BreakoutDirection = 'up' | 'down'
export type BreakoutAttempt = {
  /** Opening UTC boundary of the approach minute, never a time within it. */
  startMs: number
  /** Null when the reach is observed but the close is unproven. */
  confirmed: boolean | null
  outcome: 'unconfirmed' | 'failed' | 'held' | 'unknown' | 'pending'
}
export type BreakoutSummary = {
  startMs: number
  endMs: number
  level: number
  direction: BreakoutDirection
  approaches: number
  confirmed: number
  held: number
  /** Additional closed minutes in which missing evidence could hide an approach. */
  unknownMinutes: number
  attempts: BreakoutAttempt[]
}
export type EntryTimingCell = {
  /** Candidate UTC minute start. Unknown or provisional opens are null. */
  startMs: number
  open: number | null
  outcome: 'upper' | 'lower' | 'neither' | 'ineligible' | 'unknown'
  reason: 'touch' | 'no-touch' | 'outside' | 'missing-open' | 'provisional-open' | 'gap' | 'same-slot' | 'forming' | 'expired'
  /** Start and width of the decisive interval, never an inferred fill.
   * Both null for a fully covered interval without a touch. */
  evidenceMs: number | null
  resolutionMs: number | null
}
export type EntryTimingSummary = {
  startMs: number
  endMs: number
  upper: number
  lower: number
  /** Chronological candidate starts, each evaluated through the same exclusive end. */
  cells: EntryTimingCell[]
}
export type ChangeValue = (Omit<Bar, 'volume'> & {
  volume: number | null
  /** The open field holds the first observed quote when the opening price was unavailable. */
  partialStart?: true
}) | 'empty' | 'missing'
export type CandleChange = {
  /** Representative source interval, earliest by UTC for simultaneous changes. */
  startMs: number
  durationMs: number
  kind: 'correction' | 'backfill' | 'source-change' | 'history-refresh'
  via: 'stream' | 'recovery' | 'history'
  count: number
  before: ChangeValue
  after: ChangeValue
  parentBefore: ChangeValue
  parentAfter: ChangeValue
  parentUnchanged: boolean
  beforePin: boolean
}
export type CandleSummary = {
  startMs: number
  endMs: number
  bar: Bar | null
  forming: boolean
  partialStart?: true
  coverage: Coverage
  volume: VolumeSummary
  source: 'history' | 'live' | 'mixed' | 'none'
  stale: boolean
  change: CandleChange | null
}
/** Pending and expired boundaries describe the view, never accepted input. */
export type MagnifiedSecond = Slot | { startMs: number, pending: true } | { startMs: number, expired: true }
export type MagnifiedMinute = {
  startMs: number
  bar: Bar | null
  source: 'history' | 'live' | 'none'
  kind: 'complete' | 'partial' | 'missing' | 'empty' | 'expired'
  stale: boolean
  /** All ties for the parent candle's observed extrema are marked. */
  high: boolean
  low: boolean
  partialStart?: true
  provisionalOpen: boolean
  provisionalClose: boolean
  /** Separate provider observations, even if history supplied the minute.
   * Null without a recorded 1s price. Missing includes time before subscription. */
  seconds: { priced: number, missing: number, empty: number, pending: number, expired: number } | null
}
export type MagnifiedCandle = {
  startMs: number
  endMs: number
  bar: Bar | null
  minutes: MagnifiedMinute[]
  previousMs: number | null
  nextMs: number | null
  /** Independent minute tests over the whole candle, without the preceding
   * close or follow-up criteria of a breakout attempt. */
  level: {
    price: number
    direction: BreakoutDirection
    reached: number
    closedBeyond: number
    unknownReach: number
    unknownClose: number
  } | null
}
/** Fixed display offset in minutes east of UTC, or the device's current offset. */
export type UtcOffset = number | 'local'
export type ChartOptions = {
  timeframeMs: number
  /** Display only. Defaults to UTC. Supply a whole number from -720 to 840 or 'local'. */
  utcOffsetMinutes?: UtcOffset
  onUtcOffsetChange?(offset: UtcOffset): void
  /** Volume counts received quotes. The browser chart reports live status as
   * unverified. A published minute supplies display prices when quote coverage
   * is incomplete. Inspections use only the observed slots. */
  quoteStream?: boolean
  /** Show the two-level comparison in the candle inspector. Defaults to true.
   * Hiding it keeps the observation strip, pins and programmatic inspect(). */
  showLevelComparison?: boolean
  /** Navigation near an unloaded page on the left (older) or right (later).
   * The host owns paging, request coalescing and cancellation. */
  onHistoryEdge?(beforeMs: number, edge: 'left' | 'right'): void
  onRangeChange?(summary: RangeSummary | null, reason: RangeReason): void
  onStatus?(status: Status): void
  onResync?(): void
  onDestroy?(): void
  onPinCleared?(reason: 'expired' | 'series'): void
  onDraw?(metrics: DrawMetrics): void
}
export type Chart = {
  setSeries(series: Series): Input
  inspect(startMs: number, upper: number, lower: number): Inspection
  setTimeframe(ms: number): void
  pin(): void
  clearPin(): void
  goLive(): void
  resize(): void
  destroy(): void
}
export type ChartWithMinutes = Omit<Chart, 'setSeries'> & { setSeries(series: Series): SeriesInput }
export type ChartWithRange = ChartWithMinutes & {
  setRange(startMs: number, endMs: number): void
  getRange(): RangeSummary | null
  clearRange(): void
}
export type ChartWithBreakout = ChartWithRange & {
  /** Test a tick-aligned level over the current range. Defaults to upward breaks. */
  setBreakout(level: number, direction?: BreakoutDirection): void
  getBreakout(): BreakoutSummary | null
  clearBreakout(): void
}
export type ChartWithQuotes = Omit<ChartWithBreakout, 'setSeries'> & { setSeries(series: Series): QuoteInput }
export type ChartWithEntryTiming = ChartWithQuotes & {
  /** Compare tick-aligned boundaries for every minute start of the current range. */
  setEntryTiming(upper: number, lower: number): void
  getEntryTiming(): EntryTimingSummary | null
  clearEntryTiming(): void
}
