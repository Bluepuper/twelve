# Recorded BTC/USD measurements

On 13 December 2026, two tabs each drew 57 candles before receiving their first quote. The first tab loaded 1,440 closed UTC minutes from Twelve Data. The second reused the same history and live subscription.

| Server state | First candles | First quote | First live close | New history requests | New subscriptions |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cold | 2.346 s | 3.579 s | 21.327 s | 1 | 1 |
| Warm | 0.077 s | 1.135 s | 18.889 s | 0 | 0 |

The [browser check](../tests/live-browser.mjs) measured elapsed time from navigation in Chromium 156 at 1366 × 768. Each tab received 74 quotes, a snapshot and a later update that advanced the provider timestamp. Neither tab logged an error. These timings describe one run and depend on network conditions and provider timing.

The [stream check](../tests/live.mjs) recorded 87 quotes across three provider timestamps, with 50 price changes within repeated timestamps. Minute candles alone cannot establish the order of those changes.

To repeat the checks, follow the [local setup](../README.md#connect-twelve-data), close other live viewers and run `npm run test:live` and `npm run test:live-browser` separately. The browser check saves its report and screenshots locally in `evidence/history/`.
