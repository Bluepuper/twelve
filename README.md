# Candle Explorer

Explore BTC/USD candles, measure a price move, see which breakouts held and compare entry times. The chart combines published minute prices with quotes received from Twelve Data.

[Open the BTC/USD chart](https://twelve-sable.vercel.app/) · [Run Twelve Data locally](#connect-twelve-data) · [Design research](docs/research.md) · [Recorded live measurements](evidence/history/README.md)

## Connect Twelve Data

Use Node.js 22.18 or later and npm. From the repository root, run these commands.

```sh
npm ci
npm run build
npm run setup:key
npm run demo
```

Enter your Twelve Data key at the hidden terminal prompt. The setup command writes it to a private, Git-ignored `.env.local`. You can also set `TWELVE_DATA_API_KEY` in the server environment. Keep the key on the server and exclude `.env.local` from shared archives.

Open the local chart while the server is running. After changing the key, restart the server. A page that's open to the setup screen can then use **Check connection**. [Local BTC/USD chart](http://127.0.0.1:4173/)

### Hosted availability

The site requests recent closed minutes and streams BTC/USD quotes through `/api/twelve`. Availability depends on the configured provider key and its access to BTC/USD history and streaming. If the feed fails, the page shows its status and keeps previously accepted data visible.

Set `TWELVE_DATA_API_KEY` as a Production environment variable in the Vercel project and redeploy after changing it. Vercel runs `npm run build:site` to publish the browser files and deploys the Node.js function separately. Each warm function instance shares a subscription across its viewers. A reconnect can reach a different instance with less history. When recovery rejects that history, **Start fresh** starts a new chart and clears selections. [Vercel environment variables](https://vercel.com/docs/environment-variables) · [Vercel WebSockets](https://vercel.com/docs/functions/websockets)

The first viewer starts one [time series request](https://twelvedata.com/docs/market-data/time-series) and one [price subscription](https://twelvedata.com/docs/websocket/websocket-getting-started) in parallel. The chart draws the latest 24 hours of closed minutes as soon as they arrive. In the [measured run](evidence/history/README.md), 57 candles appeared in **2.346 s cold** and **77 ms warm**, before the first quote on either page.

**Choose a candle interval.** The chart starts at **1m**. Use the **1m**, **5m** and **15m** shortcuts, or open **More** to see all intervals. **Historical + live** covers 1m, 3m, 5m, 15m, 30m, 1h, 2h and 4h. **Live only** covers 1s, 5s, 10s, 15s and 30s. Switching intervals keeps your pinned candle and measured range.

**Live quotes only** appears above the chart for intervals under one minute. Candles group prices by the time they reach the server. If three prices share a provider timestamp but arrive in three different seconds, the 1s chart shows three candles. Seconds without a quote stay empty. [Twelve Data's HTTP candles](https://twelvedata.com/docs/market-data/time-series) start at one minute, so earlier second prices cannot be reconstructed on reload. Arrival times cannot establish trade order.

**Explore older prices.** On minute and hour charts, drag the chart to the right, scroll horizontally toward earlier times or press Page Up. Near the oldest candle the chart loads the preceding 24 hours automatically, keeping your position and zoom. Continue panning as far back as the provider has data. All minute and hour intervals reuse the same minutes. **Go live** returns to the latest prices. The chart shows up to one day at a time.

**Last quote** and the right-axis price marker update together, including when the price changes at the same provider timestamp. The time under the price shows the provider timestamp in your selected time zone. The **Forming** candle updates with each quote. A later provider timestamp closes the previous observation. The chart rounds prices to cents and counts received quotes. Live coverage remains unverified.

**Choose a time zone.** Open the selector at the bottom right of the plot. UTC is the default. Choose a fixed offset or **Local** to use your device’s current UTC offset. The chart and **Last quote** update immediately, and the demo remembers your choice after reload. Candles and measured ranges keep their UTC boundaries.

**Sparse quotes** means a closed candle has prices but some seconds are unobserved. Even 60 quotes can share a single timestamp. **History** and **Mixed** candles include published minute prices, which have no quote count. The chart shows a dash for that field. An amber underline marks missing minutes within a priced candle. Stripes mark a gap with no prices.

**Partial start** means the feed joined a minute already in progress. The amber line shows the observed high and low, and its right-hand tick marks the last price. The open reads **–**. Select the mark to see the first quote. Once published prices or enough observations establish the open, the full candle appears in the same spot. A return that needs this open stays unavailable until then.

### History requests and recovery

The server requests 1,441 one-minute UTC rows to allow for a forming candle or an overlapping page boundary. It keeps up to 1,440 distinct closed minutes per page and ignores trade volume. The key travels in the [authorization header](https://twelvedata.com/docs/introduction/libraries) to a fixed destination. Redirects are rejected. Without a key the local server makes no provider requests.

Tabs share the request, cache and live subscription. On a join, the server sends usable cached prices immediately. It allows [two minutes for publication](https://support.twelvedata.com/en/articles/5203307-data-delays) before marking older results stale. Switching timeframes or joining an active feed with fresh history does not request more history.

If history ends at 12:01 UTC and quotes start at 12:03, the chart leaves 12:02 striped until prices arrive. The server checks for that minute starting at 12:03:20 UTC, even if no new quote arrives. A minute with a partial start or an interrupted feed gets the same priority. Published prices replace the entire candle.

While viewers are connected, the server can check again 80 and 120 seconds after the minute closes if prices are still unavailable. One request can fill several minutes for everyone. The server spaces these requests at least ten seconds apart and allows at most two requests for recent history in any minute, including the initial load. A provider rate limit pauses them for five minutes.

Other sparse minutes can be refreshed in batches at least three minutes apart once a later provider minute has arrived and two minutes have passed since close. A fully observed minute needs no repair. If published prices are unavailable, the chart keeps the observations it has.

All provider history requests have an eight-second deadline and a 512 KiB limit. The last departure closes the upstream socket and stops scheduled checks. Pending requests have a one-second grace period for reloads, with one early replacement per minute after cancellation.

The browser keeps up to four nearby 24-hour pages in addition to the recent prices used by **Go live**. When the cache fills, it drops the farthest unused page. An active selection can keep its own pages available. Revisiting an evicted page fetches it again in either direction. The live subscription stays open while you browse.

Each page request uses [`end_date`](https://support.twelvedata.com/en/articles/5214728-getting-historical-data) and excludes the boundary minute. Each server instance shares simultaneous requests for the same page. It caches eight pages for up to five minutes, evicting the least recently used first. The relay allows six new page requests per minute. A provider rate limit pauses new page fetches for five minutes.

If history fails, quotes keep arriving. If streaming fails, the chart keeps the available candles and reports the connection problem.

On reload, the chart can receive both a published candle and saved quotes for the same UTC minute. If the quotes cover only part of that minute, the chart keeps the published open, high, low and close. It uses live data when the minute has full coverage or no published candle is available. Each minute counts once. The chart preserves real price gaps between candles and keeps the original quotes and corrections for existing pins.

If a published candle arrives after you pin sparse quotes, the range uses the published prices. **Pinned quotes** keeps the original observations available. Changes to those quotes appear separately from updates to the published candle.

## Measure and inspect

1. Choose **Range** and click or tap two boundaries in either order. Both snap to whole UTC minutes, including on a 15m chart. With the plot focused, use the arrow keys to step through minutes and Enter to set each boundary. Escape cancels a draft.
2. Read return, drawdown and price coverage. Open **More details** and select an extreme, peak, trough, recovery or gap to locate it on the chart. Pan, zoom or switch timeframes to examine the same interval. **Go live** resumes following the latest prices.
3. Click or tap a candle to see its time, open, high, low, close and any gaps. You can also move with the arrow keys and press Enter. On a chart of 1m or longer, select a closed candle built from live quotes to see how many seconds had prices.
4. Choose **Pin** to save those quotes. If the feed corrects a price or fills a gap, switch between **As seen** and **Now** to compare the original and updated observations. Use **Release candle** or **Clear range** to clear either selection independently.

Drag to pan or pinch to zoom on touch screens. With the canvas focused, use `+` and `−` to zoom, Page Up or Page Down to pan and End to follow live prices.

### Magnify a candle

Choose **5m** or **15m** and hold a closed candle, or select it and choose **Magnify** in the inspector. With the plot focused, move to a candle with the arrow keys and press **M**. The floating chart shows one bar for each of the candle’s 5 or 15 minutes in UTC. **H** and **L** mark every minute that shares the observed high or low. Gaps keep their place.

Move the pointer, drag a finger or press Left and Right to read each minute’s open, high, low and close. Step past either end to continue into the adjacent closed candle. The previous and next buttons jump by one candle. If you switch the main chart’s timeframe, the magnifier keeps its original interval. Close it with **Escape** or the close button. Your chart position, measured range and candle pin stay in place.

When **Breakouts** is on, the magnifier counts minutes that reached the level and minutes that closed beyond it across the whole candle. A minute can reach the level without being a new breakout attempt. **Recorded seconds** is available only for minutes with retained one-second observations. Missing seconds stay blank. Published minute prices alone cannot tell you when the high or low occurred within that minute.

### Test a breakout

After choosing a **Range**, turn on **Breakouts** in the range panel. The line starts halfway between the range high and low, rounded to the nearest tick. Drag it vertically or edit **Level** and press Enter. Choose **Up** or **Down** and use **?** to see the rules for that direction.

Select a marker to see the attempt number, minute and outcome below the counts. Use the previous and next buttons to step through attempts, including markers that overlap.

For **Up**, an **approach** starts when the previous minute closed below the level and the current high reaches it. A close strictly above confirms the attempt. It **held** if that close and the next two minute closes all finished above the level. **Down** reverses the rule, using the low and closes below the level. A close exactly on the line fails either test.

The counts always use one-minute prices. **Pending** means the cutoff came before the hold could be decided. **Unknown** means decisive evidence is missing. Switching candle widths keeps the analysis and any candle pin. On seconds charts, use the panel to inspect attempts because minute bars cannot establish a crossing second.

### Compare entry times

Choose a **Range** to open **Range Explorer** beneath the chart. The lower chart fits the whole interval with one candle per UTC minute. Pan, zoom or inspect a candle here without moving the main chart or disturbing its pin. Choose **Fit** to see the full interval again. Collapse the explorer to keep the measurement, or choose **Clear range** to remove it.

Switch on **Entry timing** and drag the upper or lower line. Each move updates the strip below the candles. For precise prices, edit the two fields and choose **Apply** or press Enter. Escape restores both applied prices.

Each cell starts one minute later and uses the same two prices and cutoff. Select a cell to highlight the starting candle and the minute that explains the outcome. Select a candle to find its cell. Scroll long strips sideways or use Left and Right to step through the starts. Home and End jump to the first and last start.

- **Upper first** or **Lower first** means that boundary was reached first. An exact touch counts.
- **Neither** means complete coverage showed no touch before the cutoff.
- **Ineligible** means the minute opened on or outside a boundary.
- **Unknown** means the open is missing or provisional, there is a gap or unfinished interval before a decision, or both prices were reached in the same bar and their order is unresolved.

The strip compares observed prices. It cannot tell you whether an order would have filled. [How the chart handles gaps and finer observations](docs/engine.md#entry-timing-analysis)

### Read the coverage

- When all quotes share one timestamp, the inspector shows that time and lists the gaps. Select a gap to zoom in on the surrounding seconds. Choose **Close detail** to return to the summary.
- Range boundaries include the start and exclude the end. Return uses the first minute’s open and last included minute’s close. Missing, provisional or forming endpoints, or a zero opening price, make return unavailable. Drawdown uses known one-minute closes and can miss a decline within a minute. A gap after the trough can conceal recovery.

## Build and verify

`npm run build` emits native ES modules, declarations and a stylesheet in `dist/`. Use `dist/chart.js` and `dist/chart.css` together. The package has no runtime dependencies.

| Command | Scope |
| --- | --- |
| `npm test` | Build and run the portable TypeScript, strict consumer, core, credential and provider checks offline. |
| `npm run test:site` | Build the hosted chart and test availability and behavior in Chromium with controlled provider responses. |
| `npm run test:provider-ui` | Exercise the local chart and provider relay in Chromium, including mouse and touch paging through older history. |
| `npm run test:browser` | Verify drawing, interaction, teardown, range and inspector behavior in the isolated chart harness. |
| `npm run bench -- --smoke` | Measure a short offline rendering and interaction workload. |
| `npm run test:live` | Require a closed-second snapshot and a later advancing WebSocket update from Twelve Data without using REST. |
| `npm run test:live-browser` | Measure cold and warm history, first quotes and first live closes in Chromium, then require both tabs to accept another advancing update. |

Browser checks require Chromium, installed with `npx playwright install chromium`. Run `npm test` first to build the library. For focused range and inspector coverage, use `npm run test:browser -- featuresMouse featuresTouch featuresRecovery`. Offline tests use controlled inputs isolated from the app. Run `node tests/acceptance/bench-reconnect.mjs` to check reconnect speed and `npm run bench` for the full rendering benchmark. Browser screenshots and benchmark reports are written to the ignored `test-results/` directory. [Verification criteria](docs/verification.md)

Both live checks use the configured key. Disconnect live viewers and run the checks separately, especially on plans that allow one upstream WebSocket connection. [Twelve Data trial](https://support.twelvedata.com/en/articles/5335783-trial)

## Use the chart library

The chart uses UTC milliseconds and half-open time ranges. Each call to `setSeries` creates a new input handle. Call `input.setHistory(snapshot)` once per handle for the closed observation stream, then `input.push(event)` for contiguous updates. Optional `input.setMinutes({ symbol, bars, stale })` accepts closed minute OHLC before or after the snapshot and can refresh independently. Pair `onHistoryEdge` with `input.setMinutePage(beforeMs, page)` to [page through history](docs/engine.md#paging-through-history). Both minute inputs leave the live cursor, status and retries alone. Rebinding the same series preserves the view, range and pin. See the [demo host](demo/quotes.js).

With `quoteStream: true`, call `input.previewQuote({ timestampMs, price })` for immediate updates. Supply the optional `receivedMs` to group sub-minute candles by server arrival. Previews leave the accepted history, measurements and live connection status unchanged. [Quote preview contract](docs/engine.md#quote-previews)

The demo sets `showLevelComparison: false` to show observations and gaps in the candle inspector. Omit this option to include the library’s two-price comparison controls. [Inspection API](docs/engine.md#aggregation-and-inspections)

Pass the candle width in milliseconds to `init` or `chart.setTimeframe`. For example, use `timeframeMs: 1_000` for a one-second chart and `chart.setTimeframe(5_000)` to switch to five seconds. The interval must be a [supported multiple of the series resolution](docs/engine.md#candle-intervals).

### Range API

The same range methods work with published OHLC bars from your own host. Supply a chart container, load `/dist/chart.css`, and pass the validated minute history for your symbol. This example measures the interval from the earliest returned minute through the last closed minute.

```js
import { init } from '/dist/chart.js'

export function mountHistory(host, history) {
  const chart = init(host, { timeframeMs: 60_000, quoteStream: true })
  const input = chart.setSeries({ symbol: history.symbol, baseMs: 1_000, tickSize: 0.01 })
  if (input.setMinutes(history) && history.bars.length) {
    const first = history.bars[0].startMs
    const end = history.bars.at(-1).startMs + 60_000
    chart.setRange(first, end)
    chart.setTimeframe(15 * 60_000)
  }
  return chart
}
```

Use `chart.getRange()` to read a copy of the measurement. Ratios are fractions. Call `chart.clearRange()` to clear it independently of a candle pin and `chart.destroy()` on unmount. For full streaming, retries and paging, see the [quote host](demo/quotes.js) and [engine contract](docs/engine.md).

With a range selected, call `chart.setBreakout(level, 'up')` or `chart.setBreakout(level, 'down')` with a price aligned to the series tick. `chart.getBreakout()` returns a copy of the counts and [individual attempts](docs/engine.md#breakout-analysis). `chart.clearBreakout()` removes the analysis and keeps the range.

Call `chart.setEntryTiming(upper, lower)` to compare all minute starts in the range. `chart.getEntryTiming()` returns a copy of the [results in UTC order](docs/engine.md#entry-timing-analysis). `chart.clearEntryTiming()` removes only this analysis.

### Library guide

| Path | Responsibility |
| --- | --- |
| [Portable core](src/core/) | Tick validation, paged minutes, retained observations, aggregation, scales, navigation and analysis. |
| [Public entry point](src/chart.ts) | Chart methods, mounting, draw scheduling, resize and teardown. |
| [Browser layer](src/browser/) | Canvas candles, axes, crosshair, gestures and inspection. |
| [Quote host](demo/quotes.js) and [feed adapter](demo/reference-feed.js) | Provider messages, older history, heartbeat, connection lifetime and retries. |
| [Twelve Data adapter](server/twelve.mjs), [history cache](server/history.mjs) and [observation store](server/observations.mjs) | Shared subscription, validated minute history and independent one-second evidence. |
| [Local server](server/server.mjs) | Loopback HTTP and WebSocket endpoints. |
