# Verification plan

These are proposed checks and budgets. Record build, environment, inputs, expected and observed results, and pass, failure or unrun status.

## Prove both inspections with one minute

Generate 60 closed one-second bars from 10:42:00 UTC on a fixed date. Use 0.01 ticks and default OHLCV of 100, 100.20, 99.80, 100 and 1. Apply three exceptions.

| Second | Initial exception |
| --- | --- |
| 12 | High 101.40 |
| 36 | Low 98.60 |
| 59 | High 100.40 and close 100.30 |

1. Pin the closed minute with upper level 101 and lower level 99. Expect **Upper first** at 10:42:12 and a lower touch at 10:42:36.
2. Deliver a newer version of second 6 changing only its low to 98.90. Expect **Lower first** at 10:42:06. The first upper touch stays at 10:42:12. Both versions must aggregate to the same OHLCV of 100, 101.40, 98.60, 100.30 and 60.
3. Toggle **As seen** and **Now** by keyboard, mouse and touch. Check shared axes and levels, one highlighted second, both lows and both answers. Redeliver the correction and expect no change.

Preload 10:41 beside 10:42 using the initial pattern with second 12’s low set to 99. Expect **Order unknown** because both levels first qualify together.

From the original 10:42 minute, mark second 6 explicitly `missing: true` and expect **Order unknown**. Replace it with a verified empty slot and recover upper first. In a separate run, mark second 20 missing and preserve upper first while flagging uncertainty about the lower touch. Choose 102 and 98 and expect no hits with full coverage, uncertainty with gaps. A missing record and a record marked missing have different meanings. Reject a snapshot with an omitted record.

## Compare recovery with uninterrupted delivery

Independently fold the synthetic server’s original mutation log in epoch and sequence order. Replace whole slots, then aggregate chronologically. Never derive expectations from client-accepted updates.

Run uninterrupted delivery and forced WebSocket disconnects. Inject a duplicate, skipped sequence and stale callback. During disconnection, correct a retained pinned second outside a short overlap. Reject any reconnect snapshot omitting unexpired history. Require one pending recovery, visible stale status and an intact pin. Recover with a full snapshot. Compare both runs against the reference for every retained slot, coverage, cursor, 1m, 5m and 15m aggregates including volume, and inspection answers. Verify the pin survives. Repeat for determinism.

Deliver sequence 43 before 42 after accepting 41. Require one resync, ignore the late callback for 42 and resume from a valid snapshot covering both. Repeat with a sequence reset in a new epoch. Include a correction that lowers the group high and a malformed bar that must never reach the chart. Advance beyond 86,400 seconds including holes. Verify that the pin clears with an explanation on expiry, late corrections cannot restore expired slots and other symbols remain unaffected.

## Exercise the actual chart

Compile the core without browser types and a strict TypeScript consumer against generated declarations. Require zero third-party charting dependencies. Import native ESM in Node without a DOM. Mount from vanilla JavaScript in a standalone page and an iframe with a resizable container. Enforce a strict content security policy excluding inline scripts and dynamic code evaluation. Label any synthetic feed fallback.

While updates arrive, pan, zoom, resize, rotate and switch timeframes. Require stable pin times, exact crosshair values and an unclamped zoom anchor within one CSS pixel. Verify **Go live** resumes following. On a physical phone, test pinch, long press, cancellation and scrolling outside the chart.

At 320 CSS pixels, inspect 900 seconds in 15m. Place adjacent hits, a single corrected second and a one-second gap in separate cases where observations share pixels. Require readable text and zoom or focus access to each exact second. Capture narrow and wide views, including flat prices and high pixel density.

## Measure responsiveness and cleanup

Retain 86,400 one-second bars per symbol. Test one symbol, then two, with one chart and one event per second per symbol. For each timeframe, warm up for 10 seconds and record three 60-second pan and zoom runs. Record device, browser, viewport and pixel ratio.

On a 60 Hz desktop target p95 draw time under 12 ms and p95 frame interval under 20 ms per run. Use monotonic draw timings and consecutive animation frame timestamps. After **Go live**, measure 60 seconds separately. Target p95 under 100 ms from local receipt to completion of the first draw showing the update. Report phone results separately. Expect zero idle redraws.

Repeat mount, connect, resize and teardown 100 times. Call `chart.destroy()` twice and verify it invokes the registered host disposer once. Nodes, listeners, observers, captures, frames, sockets and timers must return to baseline. Compare heap snapshots after garbage collection every 20 cycles and investigate sustained growth. Late callbacks must have no effect. Check globals, main chart markup and logs for leaked raw series or credentials.
