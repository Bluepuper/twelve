# Which came first?

Measure a BTC/USD move between two UTC times, then inspect the candles that explain it. The hosted chart shows Twelve Data prices. A separate local replay lets you repeat a correction and see how it changes the order of two price moves.

[Open the live BTC/USD chart](https://twelve-sable.vercel.app/) · [Run Twelve Data locally](#connect-twelve-data) · [Watch the 60-second replay](evidence/features/walkthrough.webm) · [Feature verification](evidence/features/README.md) · [BTC/USD history measurements](evidence/history/README.md)

![A pinned UTC range with the corrected 10:42 minute and the earlier upper hit alongside the lower hit seen now](evidence/features/browser/featuresMouse.png)

## Live chart on Vercel

The site requests recent closed minutes and streams BTC/USD quotes through `/api/twelve`. If the feed is unavailable, the page reports the problem and keeps any previously received data visible. Synthetic replay is available only in the local demo.

Set `TWELVE_DATA_API_KEY` as a **Production** secret in the Vercel project's [environment variables](https://vercel.com/docs/environment-variables), then deploy. Redeploy after changing the key. The browser receives only a configuration flag and market updates. Never include the key in client code, a public environment variable or a URL.

Vercel runs `npm run build:site` for the browser files in `public/` and deploys the Node.js function separately. Each warm function instance shares one upstream subscription across its viewers. A [WebSocket reconnect](https://vercel.com/docs/functions/websockets) can reach another instance with a different history. If the chart rejects a shorter history, **Start fresh** clears the previous chart and pins. Check the provider plan's connection and display limits before sharing a deployment.

## Run locally

Use Node.js 22.18 or later and npm. From the repository root, run the following commands.

```sh
npm ci
npm test
npm run demo
```

Open [the local demo](http://127.0.0.1:4173/). Leave the server running while you use the page. For a separate offline server, use `PORT=4184 npm run demo:replay` and open [the replay on port 4184](http://127.0.0.1:4184/demo/#replay). The page keeps **Twelve Data** and **Synthetic replay** separate. Only live mode requires a provider key.

### Connect Twelve Data

From the repository root, run `npm run setup:key` in a terminal. Paste the key at the hidden prompt and press Return. This creates a private, Git-ignored `.env.local` for the local server. You can also set `TWELVE_DATA_API_KEY` in the server environment. Keep the key out of chat, source code, screenshots and browser fields. The local file contains plaintext, so exclude it from any archive you share.

Run `npm run demo` and open [BTC/USD](http://127.0.0.1:4173/demo/#twelve). Restart the local server after updating its code. The [trial](https://support.twelvedata.com/en/articles/5335783-trial) allows one upstream WebSocket connection. Disconnect live viewers before running either authenticated check and run the checks separately.

The first viewer starts one [time series request](https://twelvedata.com/docs/market-data/time-series) and one [price subscription](https://twelvedata.com/docs/websocket/websocket-getting-started) in parallel. The chart draws the latest 24 hours of closed minutes as soon as they arrive. In the [measured run](evidence/history/README.md), 57 candles appeared in **2.346 s cold** and **77 ms warm**, before the first quote on either page.

**Explore older prices.** Drag the chart to the right, scroll horizontally toward earlier times or press Page Up. Near the oldest candle the chart loads the preceding 24 hours automatically, keeping your position and zoom. Continue panning as far back as the provider has data. Switching to 5m or 15m reuses the same minutes. **Go live** returns to the latest prices. The chart shows up to one day at a time.

The [price and arrival preview](evidence/design/live-quotes.png) updates with each quote. Many quotes can share one provider timestamp for about a minute. Only a later timestamp closes a second. The chart rounds prices to cents and counts received quotes. Live coverage remains unverified.

**Sparse quotes** means a closed candle has prices for each minute but some seconds are unobserved. Even 60 quotes can share a single timestamp. Choose a closed live candle to inspect the available seconds and pin them. **History** and **Mixed** candles include published minute prices, so they show a dash for the quote count and cannot establish the order of two observations. An amber underline marks missing minutes within a priced candle. Stripes mark a gap with no prices.

### History requests and recovery

The server requests 1,441 one-minute UTC rows to allow for a forming candle or an overlapping page boundary. It keeps up to 1,440 distinct closed minutes per page and ignores trade volume. The key travels in the [authorization header](https://twelvedata.com/docs/introduction/libraries) to a fixed destination. Redirects are rejected. Replay and unconfigured sessions stay on loopback.

Tabs share the request, cache and live subscription. On a join, the server sends usable cached prices immediately. It allows [two minutes for publication](https://support.twelvedata.com/en/articles/5203307-data-delays) before marking older results stale and refreshing on demand. A fresh join or timeframe change costs zero additional REST requests. There is no polling.

All provider history requests have an eight-second deadline and a 512 KiB limit. The latest day has a one-minute cooldown, extended to five minutes on rate limiting. The last departure closes the upstream socket. Pending initial history has a one-second grace period for reloads, with one early replacement per minute after cancellation.

The browser keeps up to four nearby 24-hour pages in addition to the recent prices used by **Go live**. When the cache fills, it drops the farthest unused page. An active selection can keep its own pages available. Revisiting an evicted page fetches it again in either direction. The live subscription stays open while you browse.

Each page request uses [`end_date`](https://support.twelvedata.com/en/articles/5214728-getting-historical-data) and excludes the boundary minute. Each server instance shares simultaneous requests for the same page. It caches eight pages for up to five minutes, evicting the least recently used first. The relay allows six new page requests per minute. A provider rate limit pauses new page fetches for five minutes.

If history fails, quotes keep arriving. If streaming fails, the chart keeps the available candles and reports the connection problem.

On reload, the chart can receive both a published candle and saved quotes for the same UTC minute. If the quotes cover only part of that minute, the chart keeps the published open, high, low and close. It uses live data when the minute has full coverage or no published candle is available. Each minute counts once. The chart preserves real price gaps between candles and keeps the original quotes and corrections for existing pins.

If a published candle arrives after you pin sparse quotes, the range uses the published prices. **Pinned quotes** identifies the observations used to compare the two levels. Changes to those observations appear separately from updates to the published candle.

### Use the repeatable example

Choose **Synthetic replay** for the 10:41 and 10:42 examples, or start the server with `npm run demo:replay`. This runs entirely on loopback. The replay and automated regression tests retain their fixed inputs so the correction, outages and ties can be reproduced. A synthetic correction never alters live observations. Switching sources clears the range and any pinned candle.

## Measure and inspect

1. Choose **Range**. Click or tap two UTC boundaries in either order. The preview snaps to whole minutes, even at 15m. With the plot focused, use the left and right arrows to step one minute and Enter to accept each boundary. Escape cancels the draft and keeps the previous range. Drag, zoom and switch timeframes without changing the measurement.
2. Read return, drawdown and minutes with prices. Expand the range details to locate extremes, the peak and trough, any recovery and missing intervals on the chart. A location action pauses follow. **Go live** resumes it.
3. Hover, tap or use the arrows and Enter to inspect a candle or gap. Read its UTC interval, prices, coverage and latest accepted change. Minute history alone cannot tell you which level came first. Choose a closed candle with live evidence to see the finer observations.
4. Choose **Pin** to save that evidence. After an update, switch between **As seen** and **Now**. **Release candle** lets you inspect another candle while the range stays fixed. **Clear range** leaves the candle pin in place.

## Show both features in one minute

If a live feed is already available, start there and show a historical candle. Switch to **Synthetic replay** before starting the timer.

| Time | What to show |
| --- | --- |
| 0–15 s | Reset. Choose **50m range** and open the details. From 09:53 to 10:43 UTC, the price goes from 100.30 to 100.30. All 50 minutes have prices. The extremes are 101.40 and 98.60, with volume 7,320. |
| 15–30 s | Locate the 10:15 close at 100.96 and the 10:31 close at 99.15. The drawdown is −1.79%, with no recovery in range. Switch to **15m**. Both edges cut through candles and the result holds. |
| 30–45 s | Return to **1m**, select **10:42** and choose **Pin**. The upper level 101 came first at 10:42:12. Choose **Revise 10:42:06**. Only that second’s low changes, from 99.80 to 98.90. |
| 45–60 s | Compare **As seen** and **Now**. The first observation at or below 99 moves from 10:42:36 to 10:42:06. Show the stream attribution, the unchanged minute and the unchanged range. |

Both versions of 10:42 open at 100.00, reach 101.40 and 98.60, and close at 100.30 with volume 60. Each observation identifies the **start** of a source bar. Its high and low cannot establish a path within the bar or prove a trade filled.

### Repeat the correction offline

Reset, select **50m range**, pin 10:42 and drag to an earlier time. Select **Disconnect**, wait for **Offline**, choose **Revise 10:42:06**, then **Reconnect**. The replay deliberately offers only its latest ten seconds on the first reconnect. Watch for the rejection and recovery notice. The short snapshot leaves both selections, the viewport and the earlier result intact. Full history reveals the change once, labeled **First seen during recovery**. The original evidence remains available under **As seen**. Use **Go live** to resume following.

On the local server, a disconnected replay normally expires after five minutes. If the session has expired or the server has restarted, the page keeps the stale view and offers **Reset** to start over. Reset discards both selections.

## How to interpret the evidence

- The range includes its start and excludes its end. Return needs the first minute’s open and final minute’s close. If either is provisional, missing or still forming, or the opening price is zero, return is unavailable. Interior gaps alone leave the endpoint return intact.
- Drawdown uses known **one-minute closes**. Close times mark the end of a minute. A decline within a minute can be larger. **Peak to recovery** is elapsed UTC time to the first subsequent close back at or above the peak. An unknown close after the trough can conceal a recovery. A verified empty minute cannot.
- History supplies OHLC only. A missing volume is unknown. The range labels partial totals, and Twelve Data counts received quotes separately from trade volume.
- The latest change compares accepted versions. A change predating a pin can appear here even when the two pinned versions agree. A refreshed history bar and a switch to live prices have different meanings.
- Release the candle and choose **10:41** to see a tie at 10:41:12. The order within that second is unknown.
- A missing second before the earliest hit can change the answer. A gap after a proven first hit can still affect the time of the other hit.
- A verified empty second contains no trades. It does not introduce uncertainty.
- Adjusting a level reevaluates both versions at the same prices. Restoring the pinned levels leaves later corrections intact.
- The pin records the evidence this client had at pin time. Reconnecting to the same series preserves it. A series change or expiry of pinned history clears it.

The original [plan](PLAN.md), [research](docs/research.md), [engine contract](docs/engine.md) and [verification plan](docs/verification.md) describe the design and its limits.

## Build and verify

`npm run build` emits native ES modules, declarations and the stylesheet in `dist/`. Use `dist/chart.js` and `dist/chart.css` together. The package has no runtime dependencies. TypeScript and Playwright are development tools.

| Command | Scope |
| --- | --- |
| `npm run check:core` | Type-check the portable code with the ES library only, without browser types. |
| `npm run check:consumer` | Compile a strict consumer against the generated declarations after building. |
| `npm run test:core` | Run the Node fixture, state, inspection, aggregation and recovery tests after building. |
| `npm run test:replay` | Exercise the replay server and host transport. |
| `npm run test:credentials` | Check hidden input, permissions and overwrite protection with disposable test values. |
| `npm run test:twelve` | Exercise the provider adapter with controlled local inputs. |
| `npm test` | Run all of the above, including the build, without using an API key. |
| `npm run test:provider-ui` | Check the live chart in Chromium with local provider fixtures, including mouse and touch navigation into older days. |
| `npm run test:site` | Build the hosted chart and exercise it in Chromium at desktop and phone widths with controlled provider responses. |
| `npm run test:live` | Require a real closed-second snapshot and a later advancing WebSocket update within 160 seconds. Uses the key and skips REST. |
| `npm run test:live-browser` | Measure cold and warm history, first quotes and live closes in Chromium, then require a further live advance in both tabs. Uses the key and writes [local results](evidence/history/README.md). |

The chart uses UTC milliseconds and half-open time ranges. Each call to `setSeries` creates a new input handle. Call `input.setHistory(snapshot)` once per handle for the closed observation stream, then `input.push(event)` for contiguous updates. Optional `input.setMinutes({ symbol, bars, stale })` accepts closed minute OHLC before or after the snapshot and can refresh independently. Pair `onHistoryEdge` with `input.setMinutePage(beforeMs, page)` to [page through history](docs/engine.md#paging-through-history). Both minute inputs leave the live cursor, status and retries alone. Rebinding the same series preserves the view, range and pin. See the [demo host](demo/quotes.js).

### Range API

The chart returned by `init` supports the original `Chart` and `Input` contracts. The new methods share the same selection as the built-in controls. This two-minute example uses the synthetic fixture. Supply a `#chart` container, load `/dist/chart.css` and use a module script. In a host application, supply your own history.

```js
import { init } from '/dist/chart.js'
import { SERIES, FOCUS, TIE, MINUTE, minute } from '/fixtures/minutes.mjs'

const chart = init(document.querySelector('#chart'), {
  timeframeMs: MINUTE,
  onRangeChange(summary, reason) {
    // A cleared or expired selection produces null.
    console.log(reason, summary?.returnRatio, summary?.drawdown?.ratio)
  },
})
const input = chart.setSeries(SERIES)
const history = {
  symbol: SERIES.symbol, epoch: 'example', seq: 0,
  fromMs: TIE, closedBeforeMs: FOCUS + MINUTE,
  slots: [...minute(TIE), ...minute(FOCUS)],
}
if (input.setHistory(history)) {
  chart.setRange(TIE, FOCUS + MINUTE)
  chart.inspect(FOCUS, 101, 99)
  chart.pin()
  chart.setTimeframe(15 * MINUTE)
  const summary = chart.getRange()  // A copy, with ratios expressed as fractions
  chart.clearRange()                // The candle remains pinned
}
// Call chart.destroy() when unmounting.
```

### Library guide

| Path | Responsibility |
| --- | --- |
| [Portable core](src/core/) | Tick validation, paged minutes, one day of live observations, chronological aggregation, scales, navigation, pins and inspections. |
| [Public entry point](src/chart.ts) | Mounting, chart methods, draw scheduling, resize observation and teardown. |
| [Browser layer](src/browser/) | Canvas candles, axes, crosshair, interaction and the evidence strip. |
| [Host](demo/main.js) and [feed adapter](demo/reference-feed.js) | Source selector, demo controls, snapshot delivery, heartbeat, connection lifetime and retries. |
| [Twelve Data adapter](server/twelve.mjs), [history cache](server/history.mjs) and [observation store](server/observations.mjs) | Shared subscription, validated minute history and independent one-second evidence. |
| [Local server](server/server.mjs) and [fixture](fixtures/minutes.mjs) | Loopback HTTP and WebSocket endpoints, isolated synthetic sessions and the two reference minutes. |

With the main canvas focused, use the arrow keys to move the crosshair, Enter to inspect, + or − to zoom, Page Up or Page Down to pan and End to follow live data. On a touch screen, tap to select a candle, drag to pan, pinch to zoom or hold to inspect. Select a timestamp below the evidence strip to examine nearby observations.

### Browser checks

After the build, install the test browser once and run the browser checks from the repository root. They start their own loopback servers.

```sh
npx playwright install chromium
npm run test:browser
npm run test:provider-ui
node --test tests/replay/browser-expiry.mjs
node tests/acceptance/bench-reconnect.mjs
node tests/walkthrough.mjs
npm run bench -- --smoke
npm run bench
```

The offline reconnect benchmark measures how quickly a second Chromium viewer reconnects and draws a day of sparse observations from a warm local Twelve Data relay. See the [reconnect benchmark report](evidence/history/reconnect/README.md).

The walkthrough resets Synthetic replay twice and pauses for narration. Add `--video` to record the first run as `evidence/features/walkthrough.webm`. Offline reports and screenshots go to `evidence/features/`. Use an isolated copy to preserve recorded runs.

The smoke run checks the harness in seconds. The full run takes about 25 minutes. It measures one and two simultaneous charts at 1m, 5m and 15m with 86,400 source bars each and the 50-minute range active. It writes incremental results to `evidence/features/bench.json`. To continue an interrupted run with the same build and environment, use `npm run bench -- --resume`.
