# Verification plan

Record the build, environment, inputs, expected and observed results and whether each check passed, failed or remains unrun. Browser and benchmark artifacts go to `test-results/`. [Recorded live measurements](../evidence/history/README.md)

## Compare prices and pinned observations

Use controlled inputs in the standalone chart harness. Pin a closed minute and revise one second so the earliest hit changes and the parent OHLCV stays identical. Toggle **As seen** and **Now** by keyboard, mouse and touch. Check shared axes and levels, the highlighted second and both answers. Redeliver the correction and expect no change. Verify the UTC range and its statistics remain fixed through navigation and a timeframe switch.

Cover both levels in the same second, a missing second before the first hit, a missing second after the first hit and a verified empty second. Same-second hits or missing coverage that could reverse the answer yield **Order unknown**. A later gap can preserve the first hit while leaving the other hit uncertain. Check no-hit and insufficient-coverage cases. Reject a snapshot with an omitted record. An explicitly missing slot is valid evidence of incomplete coverage.

With controlled provider responses, cover minute history before the first quote, repeated price updates within one timestamp, and a later provider timestamp closing the second. Verify published price precedence when observations are sparse and independent pin updates when late quotes change earlier observations. Check navigation through older minute pages by mouse and touch.

## Compare recovery with uninterrupted delivery

Use the test fixture’s original inputs to compute the expected result in epoch and sequence order. Replace whole slots, then aggregate chronologically. Compare against the chart’s accepted state.

Run uninterrupted delivery and forced WebSocket disconnects. Inject a duplicate, skipped sequence and stale callback. During disconnection, correct a retained pinned second outside a short overlap. Reject any reconnect snapshot omitting unexpired history. Require one pending recovery, visible stale status and an intact pin. Recover with a full snapshot. Compare both runs against the reference for every retained slot, coverage, cursor, 1m, 5m and 15m aggregates including volume, and inspection answers. Verify the pin survives. Repeat for determinism.

Deliver sequence 43 before 42 after accepting 41. Require one resync, ignore the late callback for 42 and resume from a valid snapshot covering both. Repeat with a sequence reset in a new epoch. Include a correction that lowers the group high and a malformed bar that must never reach the chart. Advance beyond 86,400 seconds including holes. Verify that the pin clears with an explanation on expiry, late corrections cannot restore expired slots and other symbols remain unaffected.

## Exercise chart interactions

Compile the core without browser types and a strict TypeScript consumer against generated declarations. Require zero third-party charting dependencies. Import native ESM in Node without a DOM. Mount from vanilla JavaScript in a standalone page and an iframe with a resizable container. Enforce a strict content security policy excluding inline scripts and dynamic code evaluation. Check that an unconfigured deployment reports live data unavailable.

While updates arrive, pan, zoom, resize, rotate and switch timeframes. Require stable pin times, exact crosshair values and an unclamped zoom anchor within one CSS pixel. Verify **Go live** resumes following. On a physical phone, test pinch, long press, cancellation and scrolling outside the chart.

At 320 CSS pixels, inspect 900 seconds in 15m. Place adjacent hits, a single corrected second and a one-second gap in separate cases where observations share pixels. Require readable text and zoom or focus access to each exact second. Capture narrow and wide views, including flat prices and high pixel density.

## Measure responsiveness and cleanup

Start with `npm run bench -- --smoke` to check the offline harness. For the full budget run with `npm run bench`, retain 86,400 one-second bars per symbol. Test one symbol, then two, with one chart and one event per second per symbol. For each timeframe, warm up for 10 seconds and record three 60-second pan and zoom runs. Record device, browser, viewport and pixel ratio.

On a 60 Hz desktop target p95 draw time under 12 ms and p95 frame interval under 20 ms per run. Use monotonic draw timings and consecutive animation frame timestamps. After **Go live**, measure 60 seconds separately. Target p95 under 100 ms from local receipt to completion of the first draw showing the update. Report phone results separately. Expect zero idle redraws.

Repeat mount, connect, resize and teardown 100 times. Call `chart.destroy()` twice and verify it invokes the registered host disposer once. Nodes, listeners, observers, captures, frames, sockets and timers must return to baseline. Compare heap snapshots after garbage collection every 20 cycles and investigate sustained growth. Late callbacks must have no effect. Check globals, main chart markup and logs for leaked raw series or credentials.
