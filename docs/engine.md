# Chart engine and feed contract

Published minute history and live observations share a chart while retaining separate coverage and recovery rules. [Recorded BTC/USD measurements](../evidence/history/README.md)

## Boundaries

The portable TypeScript core separates data, scales, state and analysis. Data validates, reconciles and aggregates slots. Scales map time and price to logical pixels and back. Chart state tracks the series, viewport, independent selections and input handles. [Measurements](../src/core/measure.ts) read the reconciled minute buckets. [Change tracking](../src/core/changes.ts) compares overlapping evidence across accepted commits. Inspections compute level crossings and compare pinned evidence. Pass in time, dimensions and coordinates. A Flutter port can translate these functions to Dart, reuse the public data contract and draw with `CustomPainter`.

The browser layer owns Canvas 2D, text measurement, gestures, resize observation and scheduling. Ship a native ES module with TypeScript declarations. Read browser globals only at initialization. The host owns provider translation, history, WebSocket and retries.

## Consumer contract

```ts
import type { BreakoutDirection, BreakoutSummary, EntryTimingSummary, RangeReason, RangeSummary, UtcOffset } from 'which-came-first'

type Bar = { open: number, high: number, low: number, close: number, volume: number }
type Slot = { startMs: number } & ((Bar & { partialStart?: true }) | { empty: true } | { missing: true })
type Cursor = { symbol: string, epoch: string, seq: number, closedBeforeMs: number }
type Snapshot = Cursor & { fromMs: number, slots: readonly Slot[] }
type Mutation = Cursor & { slot: Slot }
type Quote = {
  timestampMs: number, price: number, receivedMs?: number, cached?: true, partialStart?: true,
  pending?: Bar & { startMs: number }
}
type MinuteBar = { startMs: number } & Omit<Bar, 'volume'>
type MinutePage = { symbol: string, bars: readonly MinuteBar[] }
type MinuteHistory = MinutePage & { stale: boolean }
type Input = {
  setHistory(snapshot: Snapshot): boolean
  setMinutes?(history: MinuteHistory): boolean
  previewQuote?(quote: Quote): boolean
  push(event: Mutation): void
  disconnected(): void
}
type Status = {
  state: 'loading' | 'live' | 'stale' | 'unverified'
  newGap?: readonly [number, number]
}
type Hit = { observedMs: number, firstProven: boolean } | 'no-hit' | 'unknown'
type Inspection = { upper: Hit, lower: Hit, provisionalOpen: boolean } & (
  { first: 'upper' | 'lower' | 'neither' } |
  { first: 'unknown', reason: 'same-slot' | 'missing-coverage' }
)
declare function init(host: HTMLElement, options: {
  timeframeMs: number
  onHistoryEdge?(beforeMs: number, edge: 'left' | 'right'): void
  onRangeChange?(summary: RangeSummary | null, reason: RangeReason): void
  onStatus?(status: Status): void
  onResync?(): void
  onDestroy?(): void
  quoteStream?: boolean
  showLevelComparison?: boolean
  utcOffsetMinutes?: UtcOffset
  onUtcOffsetChange?(offset: UtcOffset): void
}): {
  setSeries(series: { symbol: string, baseMs: number, tickSize: number }): QuoteInput
  setRange(startMs: number, endMs: number): void
  getRange(): RangeSummary | null
  clearRange(): void
  setBreakout(level: number, direction?: BreakoutDirection): void
  getBreakout(): BreakoutSummary | null
  clearBreakout(): void
  setEntryTiming(upper: number, lower: number): void
  getEntryTiming(): EntryTimingSummary | null
  clearEntryTiming(): void
  inspect(startMs: number, upper: number, lower: number): Inspection
  setTimeframe(ms: number): void
  pin(): void
  clearPin(): void
  goLive(): void
  resize(): void
  destroy(): void
}
type SeriesInput = Input & Required<Pick<Input, 'setMinutes'>> & {
  setMinutePage(beforeMs: number, page: MinutePage): 'loaded' | 'end' | 'rejected'
}
type QuoteInput = SeriesInput & Required<Pick<Input, 'previewQuote'>>
```

The live host calls `setSeries` with `BTC/USD`, a one-second base and a one-cent tick. `openQuotes` returns an idempotent disposer immediately and routes minute history, immediate quote prices, closed snapshots and later mutations to separate callbacks. The callbacks apply data through the handle for that connection. The host uses `onResync` to stop an obsolete connection before making a new one. [Quote host](../demo/quotes.js) · [Quote adapter](../demo/reference-feed.js)

Each `setSeries` returns a handle scoped to one connection. Rebinding the same symbol, base and tick size preserves the stale view and selections. Changing any of them clears data, draft, measurement, range analyses, candle selection and change records. Invalidated handles ignore callbacks and reject new data. The concrete chart from `init` exposes `ChartWithEntryTiming`, which extends `ChartWithQuotes` and retains the existing `ChartWithBreakout` methods. Its `setSeries` returns a `QuoteInput` with `setMinutes`, `setMinutePage` and `previewQuote`.

## Quote previews

For a chart initialized with `quoteStream: true`, send `input.previewQuote({ timestampMs, price })` as soon as a quote arrives. Both timestamps are UTC milliseconds. The quote moves the right-axis marker and updates the forming candle, including before a snapshot. Prices at the same provider timestamp share a slot. The relay can supply `pending` on a warm join or reconnect. This is the complete open slot including the latest price, so it replaces the provisional OHLC and count for that slot.

The preview returns false for an invalidated handle, a chart outside quote mode, an invalid price or a regressing timestamp. A preview cannot satisfy a heartbeat, advance the accepted cursor or change a range, breakout or pin. Once a snapshot or mutation closes a provider slot, the accepted bar replaces its preview. A published closed minute still owns its OHLC when provider observations are sparse.

The demo also passes `receivedMs`, captured at the relay when the price arrives. On sub-minute charts this selects a separate display of actual arrivals. Each receipt contributes one price at its arrival time, even when `pending` contains many earlier prices. A missing second stays empty. The chart retains at most one day of arrivals. Check `onDraw.receiptTime` to label these charts. Arrival bars allow ordinary inspection only. Level comparisons, pins, range measurements and breakout results continue to use provider data. A host omitting `receivedMs` keeps provider time on every interval.

Receipts survive reconnects to the same series. Set `cached: true` when replaying the relay's last quote, preserving its original `receivedMs`. A replay matching the most recent timestamp, arrival and price adds no extra receipt. Two new messages with the same values still count twice. If recovery fails before a snapshot is accepted, the chart restores the prior arrival history and the demo restores the previous quote. A fresh chart starts a new arrival history.

## Display time zone

`utcOffsetMinutes` sets the initial display zone and defaults to `0` (UTC). It accepts fixed integer offsets from −720 to 840 minutes or `'local'` for the device’s current UTC offset. The picker calls `onUtcOffsetChange(offset)` when the viewer chooses a zone. Use `formatTimestamp(utcMs, offset)` from the chart package to format a matching timestamp elsewhere in the host and `utcOffsetLabel(offset)` to get the corresponding label, such as `UTC+05:45`. The demo stores the selection in browser storage.

Feed timestamps, candle alignment, viewport coordinates, measurements and pin bounds use UTC milliseconds. Changing the display zone updates the labels for those same instants.

## Candle intervals

`timeframeMs` and `chart.setTimeframe(ms)` accept the same UTC candle widths. Each must be an exact multiple of the series' `baseMs`. The controls disable incompatible choices. Passing an unsupported width to the API throws `RangeError` and leaves the current chart intact.

| Candle widths | Price inputs |
| --- | --- |
| 1s, 5s, 10s, 15s, 30s | Recorded arrivals when `receivedMs` is supplied, otherwise provider observation slots and their preview |
| 1m, 3m, 5m, 15m, 30m, 1h, 2h, 4h | Observations and, for minute-compatible series, published UTC minutes |

For example, `chart.setTimeframe(5_000)` groups a one-second series into intervals such as [10:42:05, 10:42:10). The candle uses the five slots starting at :05 through :09. A correction at :10 belongs to the next candle. If a published minute overlaps those slots, the seconds chart still shows just the recorded observations. Its price marker and navigation follow the observation window. Panning here never requests older minute pages.

The viewport spans up to 1,440 sub-minute candles at a time. Changing the candle width keeps the original UTC bounds of a pin or measurement. Ranges still snap to whole minutes and drawdown still uses one-minute closes. Locating a range value switches the chart to 1m if the value depends on published minute history or falls outside the retained observations.

## Closed minute context

For a series whose base divides one minute, a host can send a complete set of closed UTC minutes with `input.setMinutes({ symbol, bars, stale })` on either side of the live snapshot. Each price must align with the series tick. Supply one bar per available opening time and omit gaps. The host determines which minutes have closed. The core validates and copies up to 1,440 unique minutes spanning at most one day. A malformed set or a regressing minute end returns false atomically. With paging enabled, a refresh replaces the minutes within its bounds and retains older pages.

Minute and hour charts can draw, pan and zoom as soon as either source supplies data. Their displayed time range includes both. `onDraw.frontierMs` and `onStatus` describe only the live evidence stream. Before that stream synchronizes, a chart can display published prices with a null live frontier. The `minutes` and `history-error` messages on `/twelve` never reset retries or satisfy a heartbeat.

The core keeps minute bars separate from the rolling, time-indexed observation array. The array grows with accepted slots up to one day of coverage and distinguishes missing slots from verified empty slots. The core builds minute and hour candles in UTC order, choosing one price source per minute regardless of arrival order.

- A complete live minute takes precedence, including corrections. A fully verified empty minute stays empty.
- With `quoteStream: true`, a published closed minute supplies all four prices when the live stream covers only part of that minute. This also applies when the live frontier is still inside the published minute. Without a matching published candle, the chart shows the available observations.
- By default, any live prices take precedence. A matching historical bar can supply prices when live prices are missing.

The last-price marker follows the current preview when available and otherwise uses the latest displayed close. A live update invalidates only affected aggregates, including retention edges and new gaps. Historical trade volume is discarded. Published prices never fill missing observation slots or advance the live frontier.

In quote mode the chart distinguishes missing minutes from unobserved seconds. **Sparse quotes** marks a closed candle with minute prices and gaps in the underlying quote observations. Those observations remain partial for range calculations and inspection. A published minute with sparse overlapping observations has full minute prices. The chart reserves the amber underline for a priced candle missing whole minutes and stripes for a gap without prices.

**Partial start** marks an opening price the relay could not observe. On a new upstream connection or after a skipped UTC minute, the relay sets `partialStart: true` if the first quote arrives partway through a previously unseen minute, after its opening second. Joining an existing relay leaves the original observation unchanged.

Until the open is established, the chart draws an amber high–low line with a tick at the last observed price. An amber diamond identifies the affected interval. The readout shows a dash for the open and the inspector labels the first quote separately. If the first observation was at `:25`, a late observation at `:00` can establish the open. If the provider already stamped the partial start at `:00`, the chart needs a published candle or complete coverage. The original quotes remain available for inspection.

The relay checks for skipped UTC minutes at the end of cached or fetched history and between successive live minutes. A late quote or a published bar can supply a missing minute. The relay never shifts a quote to a neighboring minute or carries a close forward to fill a gap.

Missing minutes, partial starts and sparse minutes interrupted by a disconnect get priority. The first history check is due 20 seconds after the UTC minute ends. If the row is absent, further checks are due at 80 and 120 seconds after close. A single request checks all due minutes and skips deadlines already past. A timer can request closed prices even if the provider timestamp has stopped advancing. Only the provider stream can close an observation. Published prices retire the corresponding checks. An abandoned request leaves the checks pending.

The relay counts distinct provider seconds in each live minute. Repeated prices at the same timestamp count once for coverage. Unresolved sparse minutes qualify for a shared batch once the two-minute publication window has passed, a later provider minute has arrived and at least three minutes have elapsed since the previous rolling-day request started. A successful batch retires the checked minutes even if the provider omits a bar. A failed batch can retry each affected minute once. Newer batches can still supply previously omitted prices.

Historical and mixed candles support ordinary inspection, including time bounds, available prices, source, freshness and coverage. They cannot start a new level inspection or pin. A live pin saved before an overlap keeps its original UTC bounds, and both versions of its inspection use only observation slots. Only an advancing live frontier can close live candles or expire the pin through retention.

With a saved quote pin, the displayed candle and its underlying observations can change independently. A published minute can supply the range prices while the pin still reports an earlier set of received quotes. The inspector labels the pinned values and distinguishes the latest accepted change to those observations from a history refresh. A correction in the observations alone cannot alter the published OHLC or add quote counts to the range.

### Provider requests and caching

The relay requests 1,441 one-minute UTC rows to allow for a forming candle or an overlapping page boundary. It keeps up to 1,440 distinct closed minutes per page. Requests go to a fixed endpoint with the key in the authorization header, reject redirects and enforce an eight-second deadline and a 512 KiB response limit. [History adapter](../server/history.mjs)

Repeated rows for a requested minute must agree on all four prices after rounding to cents. A conflict rejects the response and leaves cached prices intact. A later valid refresh can revise those prices. When only rows at the excluded page boundary arrive, they must also agree before the relay can declare the end of history.

A new viewer can receive cached prices immediately. The latest day has a [two-minute publication allowance](https://support.twelvedata.com/en/articles/5203307-data-delays) before cached prices show as stale. Viewer requests and repairs share a single in-flight request and a limit of two starts per rolling minute. Priority checks wait at least ten seconds after the previous start. Ordinary cache refreshes wait one minute. Rate limiting pauses both for five minutes. A stream failure lets an in-flight request finish within its existing deadline. The last departure closes the upstream socket, suspends scheduled work and gives an ongoing request a one-second grace period for reloads, with one early replacement per minute after cancellation.

## Paging through history

Set `onHistoryEdge(beforeMs, edge)` to request a page as navigation approaches either edge of the loaded window. The first argument gives the exclusive UTC minute boundary of the requested day. The second identifies the edge to highlight while loading, `'left'` for older prices or `'right'` when returning toward live prices. Existing handlers can ignore the second argument. The host coalesces repeated gestures, cancels obsolete requests and handles empty pages and retries. The initial fit, a live tick and a timeframe switch do not request older prices.

The [quote host](../demo/quotes.js) fetches `GET /twelve?before=<ms>` locally or `GET /api/twelve?before=<ms>` on the hosted site, with the header `X-Chart-History: 1`. A successful response contains `{ symbol, bars }`. An empty array ends paging. A failed request leaves live delivery and the current chart intact.

The relay uses Twelve Data’s `end_date` and excludes the boundary minute. Each instance shares simultaneous requests for the same page and caches eight pages for up to five minutes, evicting the least recently used first. It allows six new page requests per minute. A provider rate limit pauses new page fetches for five minutes. [Twelve Data historical data](https://support.twelvedata.com/en/articles/5214728-getting-historical-data)

Pass the response to `input.setMinutePage(beforeMs, page)` on the handle that requested it. All rows must fall in `[beforeMs − 86_400_000, beforeMs)`. An invalid page or an obsolete handle returns `'rejected'` without changing the chart. An empty page returns `'end'`. A successful load returns `'loaded'` and preserves the UTC position, span and follow state.

The chart keeps up to one day in view and four nearby pages in memory. Each page owns its minute prices and caches minute and hour candles as they are read. Evicting the farthest unused page releases all of them. A measurement, draft or selected candle can keep its pages beyond that budget. Revisiting an evicted page requests it again.

**Go live** uses a separate recent window. Page boundaries stay fixed as the latest day refreshes. The chart keeps the minutes between the previous page boundary and the latest day until they form a full page, then moves that page into the same bounded cache. This avoids requesting nearly identical days when the live feed advances by a few minutes. Live observation retention and the maximum measurement duration remain one day.

## Recovery and coverage

Use integer UTC milliseconds and half-open intervals. The live relay groups received quotes by provider timestamp. A later timestamp closes the pending second. Late quotes can replace a retained closed bar, including backfilling an unobserved second. The OHLC comes from received prices and `volume` counts quotes. Multiple quotes can share a timestamp and sparse coverage remains unverified. The library accepts whole, closed bars for any base that divides the timeframe exactly. Validate symbol, aligned times, finite prices, nonnegative volume and `low ≤ min(open, close) ≤ max(open, close) ≤ high`. Use integer price ticks internally and display the evidence resolution.

1. The first snapshot establishes the earliest history time `A = fromMs`. For exclusive provider frontier `F = closedBeforeMs`, retain `[max(A, F − 86_400_000), F)`. The relay accounts for that entire window through sequence `seq` on every connection, including the latest effect of each revision. The chart input requires dense coverage with one explicit bar, verified empty or missing record per base slot. Reject duplicates, omissions, oversized windows and short reconnect snapshots. Validate before atomic replacement. A rejected snapshot cannot move the frontier, drop history or expire a pin.
2. Only a fresh connection's snapshot may establish a new sequence epoch. Reset sequence comparison across epochs while preserving the same coverage requirement and nondecreasing frontier. Within an epoch reject regressing snapshot cursors. For the same sequence, require identical overlapping contents after tick normalization. The frontier can advance over a matching overlap. Identical contents produce no revision. Accept one snapshot per handle, commit state, then publish live status. For separate HTTP history and streaming, subscribe first, buffer events and apply the contiguous suffix above the snapshot cursor. Restart on overflow. Providers without a consistent cursor require overlapping refresh and an unverified status.
3. Within the accepted epoch, ignore duplicate or older sequences before checking the frontier. Apply exactly the next sequence, replacing the whole closed slot. Advance the cursor even for corrections older than retention. Mark skipped closed slots missing. Verified empty means no trades. Slots beyond the frontier remain pending. Report new gap ranges once for host repair. Never infer coverage from wall time.
4. On disconnect, bad snapshot, malformed mutation, sequence jump, epoch mismatch or regressing frontier, invalidate the handle, freeze accepted data, emit stale status and invoke `onResync` once if still current. The host also signals disconnect on heartbeat timeout or an advertised sequence ahead of local state. After five failed retries stay stale until manual retry resets the counter.

The relay at `/twelve` locally and `/api/twelve` on the hosted site uses the `sparse-v1` snapshot encoding when more than 60 seconds are missing and missing seconds cover at least half the window. It sends `fromMs` and `closedBeforeMs` for the range, `symbol`, `epoch` and `seq` for the cursor, `missingCount` for the number of omitted seconds and `observed` for the observed bars. `openQuotes` validates the compact payload and reconstructs the dense `slots` array with an explicit missing record for each omitted second. The chart then validates that snapshot before accepting it. Consumers of the relay should use `openQuotes` or decode both wire formats. Short or dense snapshots send explicit `slots`.

## Pinned UTC range

`chart.setRange(a, b)` sorts two distinct, minute-aligned UTC boundaries. The interval must overlap the displayed history, span at most one day and use a series whose base divides a minute. Invalid requests throw `RangeError` and preserve the selection. `[startMs, endMs)` includes the minute at the start and excludes the one opening at the end. A first gesture boundary is a separate draft. Escape cancels it. The same state path commits the second boundary and API requests.

The measurement is independent of the candle selection, displayed timeframe, following state and visible window. A 15m candle can be partly shaded. Pan, zoom and resize have no effect on the numbers. Only an explicit locate action navigates to a statistic. Active measurements refresh after relevant accepted data or retention changes. Retention keeps the original bounds, identifies lost coverage and clears a fully expired interval with a notice.

`getRange()` returns a detached copy or `null`. The optional `onRangeChange(summary, reason)` receives a separate copy for `set` and changed results (`update`), or `null` for `clear`, `series` or `expired`. A correction can change the inspector without changing a range result. See [the strict consumer](../tests/core/consumer.ts) and [public types](../src/core/types.ts).

| Field | Interpretation |
| --- | --- |
| `coverage` and `gaps` | Expected and priced minute counts, split by history and live price source. Partial closed minutes with prices count once. Missing, verified empty, partial, forming and expired runs retain their UTC boundaries. A forming price can appear in the ordinary inspector while the range waits for it to close. |
| `open`, `close`, `returnRatio` | Use exactly the first minute’s open and last included minute’s close. Return is `close / open - 1`, a fraction. A missing or provisional endpoint, a forming endpoint or zero opening price suppresses return. Historical OHLC supplies its own endpoints. A partial start makes the open provisional. Missing slots before the first observation or after the last make the corresponding finer endpoint provisional. Interior gaps alone leave return available. |
| `high`, `low` | Observed extrema with the earliest matching UTC minute start or finer source slot. No assumed time within a history minute. |
| `volume` and `stale` | A known total or observed subtotal, contributing minutes, partial flag and unit (`volume` or `quotes`). Verified empty minutes contribute zero. History OHLC and missing minutes contribute no known amount. A fully unknown value is `null`. Stale minute history is labeled independently of live transport status. |
| `drawdown` | The most negative `trough / peak - 1` among known 1m closes with a positive preceding peak. Close timestamps are **exclusive minute ends**. Equal losses use the earliest peak, then earliest trough. Fewer than two usable closes or no positive preceding denominator gives `null`. A flat or rising series gives zero with no peak, trough or recovery interval. |
| `drawdown.recovery` | The first subsequent known close at or above the selected peak gives `recovered`. Its time minus the peak time is **Peak to recovery**. A missing or provisional close after the trough before recovery gives `unknown`, even if a later close qualifies. Verified empty minutes add elapsed time without uncertainty. `none` means no recovery in range. Zero drawdown uses `not-needed`. |

For example, minute closes of 100, 120, 90, 115 and 120 lose 25% from the second close to the third. Correcting 90 to 96 reduces this to 20%. In both cases the fifth close recovers, three minutes after the peak and two after the trough. A close-based metric cannot measure an excursion entirely within a minute.

## Breakout analysis

Call `chart.setBreakout(level, direction)` after setting a range. The direction defaults to `'up'`. A missing range, invalid direction or price off the series tick raises `RangeError` and leaves the previous result intact. `chart.clearBreakout()` keeps the range and candle pin. Clearing or losing the range also clears its analysis.

The chart evaluates one reconciled bar per closed UTC minute in `[startMs, endMs)`. It reads the minute immediately before the range only for its close. An attempt's `startMs` identifies the minute that reached the level. Its marker represents that whole minute. No crossing time within the minute or execution price is inferred.

| Count | Up | Down |
| --- | --- | --- |
| `approaches` | Previous close < level and current high ≥ level | Previous close > level and current low ≤ level |
| `confirmed` | Approach closes > level | Approach closes < level |
| `held` | Confirmation and the next two consecutive closes are all > level | Confirmation and the next two consecutive closes are all < level |

`chart.getBreakout()` returns `null` when inactive or a detached summary with the range bounds, level, direction, these nested counts, `unknownMinutes` and chronological `attempts`. A missing preceding close cannot be replaced by an earlier close. `unknownMinutes` counts minutes where an approach is possible but unproven. Such minutes are excluded from the approach count. An observed extreme can prove a reach even in a partial minute. The close must satisfy the same endpoint rules as a range close.

Each proven attempt reports `confirmed` as `true`, `false` or `null` if the close is uncertain. Its `outcome` distinguishes `unconfirmed`, `failed` after confirmation, and `held`. A confirmed attempt still waiting for closes at the cutoff is `pending`. Missing decisive evidence yields `unknown`. A known close on or across the line in the wrong direction rules out a hold even if the other follow-up close is missing.

Changing the displayed timeframe leaves the one-minute calculation intact. Accepted corrections can change an attempt even when the range totals stay the same. Selecting a marker leaves the viewport and candle selection alone. Rejected recovery retains the last accepted analysis.

## Entry timing analysis

Call `chart.setEntryTiming(upper, lower)` after choosing a range. Both prices must align with the series tick and `lower < upper`. Invalid prices or a missing range raise `RangeError` and leave any accepted analysis intact. The [strip](../README.md#compare-entry-times) starts with boundaries a quarter of the way in from the observed low and high, rounded outward to ticks. A flat range gets one tick on either side. Without prices, enter the boundaries manually.

`chart.getEntryTiming()` returns `null` when inactive or a detached `EntryTimingSummary` with `startMs`, `endMs`, `upper`, `lower` and chronological `cells`. Each [cell](../src/core/types.ts) evaluates `[cell.startMs, endMs)` using the same two prices. It includes the known `open` or `null`, an `outcome` and a `reason`. Its `evidenceMs` and `resolutionMs` identify the start and width of the decisive interval. These are both `null` for `neither`, which requires the entire interval. A published bar can identify a minute only. No execution price or time is inferred.

| Cell outcome | Evidence |
| --- | --- |
| `ineligible` | The known open is at or above the upper price or at or below the lower price. This open can still prove a touch for an earlier start. |
| `upper`, `lower` | The open is strictly between the boundaries and the earliest proven reach is a high at or above the upper price or a low at or below the lower price. |
| `neither` | Coverage through the last included minute is complete and neither boundary was reached. |
| `unknown` | The start lacks a reliable open, a gap or a pending interval prevents a decision, or one indivisible bar reached both prices without establishing their order. |

The [reconciled source](#closed-minute-context) supplies each minute once. A verified empty minute has no opening price for its own start and cannot hide a touch for earlier starts. With `quoteStream: true`, published OHLC stays intact when sparse quotes overlap it. When accepted observations supply the minute, the chart checks closed slots in provider time. A complete sequence through the first touch is sufficient, even if a later slot is missing or still forming. Preview quotes and relay arrival times never decide the order.

Range Explorer fits the selected UTC interval to an independent one-minute viewport. It reads the same accepted minutes without paging or opening a second feed. Selecting a cell highlights its start and the minute containing `evidenceMs` when present. The text retains the exact resolution of finer observations. Selecting an explorer candle selects the matching start.

Explorer gestures leave the main viewport, range and candle pin in place. Switching timeframes leaves the analysis unchanged. Accepted corrections refresh the strip even when range totals are unchanged. Rejected recovery preserves the last accepted result. `chart.clearEntryTiming()` leaves the explorer, range, breakout analysis and pin in place. Clearing or losing the range closes the explorer and removes its analyses.

The engine works backward from the cutoff, carrying the earliest decisive event into each earlier start. At the same two levels, it can reuse the result of scanning an unchanged minute. A correction replaces the affected minute even when its OHLC is identical, so the engine checks the order of touches again.

## Candle magnifier

The [magnifier](../README.md#magnify-a-candle) is an inspector control. It requires no additional host API or data request. Its cursor is independent of the main chart selection and any **As seen** pin. An open magnifier follows the latest accepted data for the same UTC interval, even if the chart switches timeframe. Rejected recovery leaves the accepted detail intact.

The magnifier opens on a closed 5m or 15m candle and steps between adjacent closed candles of that duration. For a candle beginning at `t` with `n` minutes, slot `i` covers `[t + i × 60_000, t + (i + 1) × 60_000)` for `0 ≤ i < n`. The series base must divide one minute. The same [source rules](#closed-minute-context) as the main chart supply each slot’s OHLC. Every minute matching the observed high or low gets a marker, including ties. Missing minutes occupy their full width and verified empty minutes have no price. Gaps can hide other extremes.

With an active breakout level, counts cover the entire magnified candle, even when the measured range clips it. For an upward level count each high at or above it and each known close strictly above it. For a downward level use lows at or below it and closes strictly below it. There is no preceding-close condition here. A partial minute can prove a reach, but an unobserved final price can leave the close unknown.

The seconds view opens only when the selected minute contains a retained one-second price in provider time. A published minute can supply OHLC while sparse observations for that minute remain available separately. Unobserved seconds remain distinct from verified empty slots. Seconds beyond the accepted live frontier are pending. Previously covered seconds lost to retention are expired. Neither provisional quotes nor relay arrival times fill these gaps. A single second can contain multiple prices and cannot establish their order or a fill.

## Aggregation and inspections

Keep one symbol per chart. For each supported duration `D`, group starts by `floor(t / D) × D`. Scan each group for first open, maximum high, minimum low, last close and summed volume. Recompute affected groups on replacement or expiry so an old high can decrease. Distinguish forming, closed incomplete and closed complete groups. Flag truncated boundaries and leave intervals without prices blank.

**Ordinary inspection.** A hover, tap or keyboard selection reads its UTC interval, OHLC and supported volume, closed or forming state, coverage and latest accepted change. A closed interval can have incomplete coverage. Explicit missing evidence has no known price. A verified empty interval has no trades. For sub-minute candles, coverage counts source slots. On minute and hour charts with a minute-compatible base, coverage counts minutes.

**Latest change.** Each affected retained candle keeps its most recently accepted difference, including unpinned candles. The record contains before and after values, the affected minute or finer slot, and the parent comparison. A new slot records newly closed observations. A missing observation filled later is a backfill. A change to overlapping observations can be received via stream or first seen during recovery. Multiple simultaneous differences use a count and the earliest affected UTC slot as a representative. This says nothing about their arrival order. Historical price changes are history refreshes. Live evidence taking precedence over history is a source change. Stale-only refreshes, duplicate deliveries, rejected snapshots and invalid handles add no revision. Initial data establishes a baseline.

When a priced `ChangeValue` has `partialStart: true`, its `open` contains the first observed quote. The inspector distinguishes that quote from the published open even if the two prices match.

A correction to `partialStart` alone counts as a change to the observation. An earlier quote in the same minute can also resolve the open. If that quote falls outside a five-second pin, **Now** can change while **As seen** and the count of edits inside the pin stay fixed.

**Inspector display.** The BTC/USD demo sets `showLevelComparison: false`. A closed candle built from live observations shows coverage, observed prices and gaps. Pinning lets the viewer compare the original observations with later corrections. The option controls the two-price inputs, result and markers in the inspector. It defaults to `true` and leaves `chart.inspect()`, pins and breakout analysis available in either mode.

**Two-price comparison.** Call `chart.inspect(startMs, upper, lower)` on a closed candle with underlying observations to get a copied `Inspection`. Require tick-aligned `lower < open < upper` when selecting the interval. Flag an observed open preceded by missing slots as provisional. A gap remains inspectable even when there is no price for a level comparison.

Record the first observed slot with `high ≥ upper` and the first with `low ≤ lower`. A gap before either observation makes that hit's first time unproven. A gap before the earliest hit makes order unknown. Otherwise two hits in one indivisible slot have unknown order. A later gap preserves a proved first hit. With no observation, report no hit only under complete coverage. If both levels have no observations, return `neither` with complete coverage and `unknown` otherwise. Verified empty slots cannot hit a level.

**As seen.** The built-in Pin control calls `chart.pin()` to copy one interval's UTC bounds, slots, coverage, levels and cursor. Draw As seen and Now on shared axes in the inspector. Highlight changed slots and recompute outcomes after corrections or recovery even when parent OHLCV matches. A corrected open never moves the levels. User edits evaluate both versions at identical new levels with original bounds and evidence intact. Keep the main viewport steady and the pin across timeframe changes. Clear on `chart.clearPin()`, series change or genuine expiry of any pinned slot. Label a latest change that predates the pin separately. A second change replaces the latest record while the independent pinned baseline stays intact.

## View, responsiveness and teardown

For UTC start `L`, span `S` and plot width `W`, use `x = (t − L) × W / S` and center candles at interval midpoints. Drag subtracts `dx × S / W` from `L`. For wheel or pinch, invert the old pointer or midpoint to time `a`, clamp span, then set `L' = a − newX × S' / W`. Clamp to history with room for the forming candle. Preserve center and span across timeframe changes where possible. Navigation pauses follow. `chart.goLive()` restores it. Corrections never scroll the chart.

Reserve stable axis gutters. Pad visible extrema, guarantee a nonzero range and use `y = height × (max − price) / (max − min)`. Expand immediately for new extrema and defer shrinking during gestures. Space measured UTC labels and tick-aligned 1/2/5 price steps. Hover and tap invert the same scales. Capture pointers through drag and pinch, releasing on cancellation.

Apply every mutation in order, coalesce pointer motion and schedule at most one animation frame. Index by slot, cache aggregates and visit visible buckets plus one neighbor per side when drawing. Avoid history scans during hover. Resize the backing store for device pixel ratio, retaining logical coordinates. Suspend painting and hit testing at zero size and redraw on resize.

Keep raw series out of globals, markup, logs and callback results. Browser data remains inspectable. Keep provider secrets on the server. Idempotent `destroy()` first invalidates handles and cancels pending notifications, then invokes `onDestroy` once. The registered host disposer detaches handlers before closing sockets and cancels requests, heartbeats and retry timers. In a final cleanup step release capture, detach library subscriptions, listeners and observers, cancel frames, clear data and remove owned nodes.
