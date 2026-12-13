# What happened inside the move?

This is a qualitative comparison of documented workflows and selected user reports. It includes no head-to-head speed measurements. The design goal is to let someone inspect the evidence for a price move and see how that evidence changed, directly on the chart.

## A flat return can hide a decline

On the replay, 09:53 opens at 100.30 and the last minute closes at 100.30. Between those prices, the 10:15 close of 100.96 falls to 99.15 by 10:31. That is a 1.79% drawdown on minute closes. The user needs to see both the return and the path, then inspect the moments that explain them.

[TradingView’s date and price range tools](https://www.tradingview.com/support/solutions/43000516996-date-and-price-range-drawing-tools/) use two anchors and shading to show distance in time or price. Available statistics include bar count, elapsed time, percentage change and volume. The direct manipulation works well. For this chart we anchor the measurement in UTC and use the data at those times to supply the prices. Redrawing the chart at 15m should never add the eight minutes before 09:53 or the two after 10:43. We keep a single measurement, label price coverage and let people jump to the actual closes behind drawdown and recovery.

[TradingView’s intrabar example](https://www.tradingview.com/pine-script-docs/faq/times-dates-and-sessions/#how-can-i-track-highs-and-lows-for-periods-within-a-bar) uses finer data to measure a period whose boundary falls inside a larger bar. Here, the retained minute series answers the range question at every chart resolution. Measuring drawdown on the visible bars would change the answer with zoom. Using the highest high and lowest low could also put the low before the high. Chronological closes give a repeatable measure and an explicit resolution. They can miss declines within a minute, which is why the inspector and observed extrema matter.

## Which came first?

The 10:42 candle opens at 100, reaches a high of 101.40 and a low of 98.60, then closes at 100.30. Which level did it reach first, 101 or 99? Both sequences fit those four numbers. In [one TradingView discussion](https://www.reddit.com/r/TradingView/comments/1czee9h), a user wanted replay to show the completed candle immediately. A respondent wanted to see the order of the high and low. An optional inspector lets each person choose.

TradingView’s hosted platform already offers several routes into this question.

- [Bar Replay](https://www.tradingview.com/support/solutions/43000474024-how-do-i-turn-bar-replay-on/) steps through history and can synchronize multiple charts.
- [Bar Magnifier](https://www.tradingview.com/support/solutions/43000669285-what-is-bar-magnifier-backtesting-mode/) uses smaller bars to simulate strategy fills. Its table specifies ten-second bars for a one-minute chart. Both levels could be reached in the same ten-second bar.
- Pine’s [`request.security_lower_tf()`](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/) gives scripts the available intrabars in time order. Coverage varies, and some intervals may have no trades. A script can build its own analysis.

Our inspector accepts a candle or a gap. Minute history supports prices even before the first quote. Only a closed candle with observation evidence can show which slot reached each level first. If both levels first appear in the same second or missing observations could reverse the result, the inspector shows **Order unknown** and gives the reason. A quiet second alone cannot establish a connection failure. Even a fully covered second cannot prove a tick path or a fill.

## As seen

An exchange or broker can revise a bar after it closes. TradingView’s [repainting guide](https://www.tradingview.com/pine-script-docs/concepts/repainting/) explains why a refresh can reveal different historical prices. On [Alpaca’s stock stream](https://docs.alpaca.markets/us/docs/real-time-stock-pricing-data#updated-bars-updatedbars), a late trade can trigger a revised minute bar carrying the original minute’s timestamp. Each feed determines which finer observations are available.

Pin one candle’s observed seconds, coverage and chosen levels. After a correction or backfill, toggle between **As seen** and **Now** by tap, click or keyboard. Shared axes hold prices in place. The latest accepted change is available even on a candle the viewer never pinned. A second change can replace that short record while the pin still answers “what did I see when I decided?” Each affected retained candle needs just its latest change. The active pin also keeps its baseline and the latest change to its observed slots, so a published price refresh cannot mask a quote correction. A recovery snapshot cannot establish the order of edits learned together.

Suppose the original observations first reach 101 at 10:42:12 and 99 at 10:42:36. A correction changes the low at 10:42:06 from 99.80 to 98.90. The lower level now comes first. The minute’s open, high, low and close remain 100, 101.40, 98.60 and 100.30. Its volume also stays unchanged. Comparing just the two minute candles would hide the change. A backfill can also turn an incomplete answer into a supported one. The pin preserves what this client had when the user selected it.

## Lessons for the chart engine

TradingView’s two embeddable libraries have separate data contracts. The remaining tools offer useful design precedents. The chart uses TypeScript and Canvas directly.

| Reference | Documented behavior and design consequence |
| --- | --- |
| TradingView Advanced Charts | [Streaming](https://www.tradingview.com/charting-library-docs/latest/connecting_data/datafeed-api/required-methods/) replaces the latest bar or appends. Historical changes require a cache reset and reload. [Reconnection and gaps](https://www.tradingview.com/charting-library-docs/latest/connecting_data/Datafeed-Issues/) need integration choices. Reconcile overlapping history by timestamp and keep the pin intact. |
| TradingView Lightweight Charts | [Historical updates](https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ISeriesApi#update) can revise earlier points. A [v5.0.6 report](https://github.com/tradingview/lightweight-charts/issues/1875) describes viewport jumps during updates. The project later [addressed jumps during a drag](https://github.com/tradingview/lightweight-charts/pull/2157). Test arrivals while the pointer is down. |
| Highcharts Stock | [Ordinal spacing](https://api.highcharts.com/highstock/xAxis.ordinal) compresses missing time. [Pixel-based grouping](https://www.highcharts.com/docs/stock/data-grouping) combines OHLC values. Use grouped values for drawing and original seconds for analysis. |
| amCharts Stock | A [gapless axis](https://docs.amcharts.com/v5/charts/xy-chart/axes/gapless-date-axis/) removes empty periods. Preserve elapsed time in the inspector so a missing second remains visible. |
| Apache ECharts | [Dynamic updates](https://echarts.apache.org/handbook/en/how-to/data/dynamic-data/) use option diffs. [Inside zoom](https://github.com/apache/echarts-doc/blob/master/en/option/component/data-zoom-inside.md) handles wheel, drag and touch. Keep the user’s viewport independent of incoming data. |
| [uPlot](https://github.com/leeoniya/uPlot) | Canvas and cursor synchronization coexist with application-owned aggregation and plugin-based panning. Budget explicitly for both gestures and data processing. |
| [D3 Zoom](https://d3js.org/d3-zoom) | Bounded transforms work with Canvas. Keep the time under the pointer or pinch midpoint stable while zooming. |

## A strong alternative to defer

TradingView’s [same-percentage comparison](https://www.tradingview.com/support/solutions/43000543053-compare-see-how-symbols-perform-side-by-side/) rebases on pan or zoom. [One user requested](https://www.reddit.com/r/TradingView/comments/vj1lxp) a fixed starting point, and [a community script](https://www.tradingview.com/script/QYqv9jdz-PPP-Info-Table-Anchor-Corr-Alpha-Beta-v3/) demonstrates anchored benchmarks. Pinning a common start across symbols would help, but it introduces baseline selection and missing-data choices for each series. A range and a candle can share the same accepted evidence. We also deferred period overlays and reconnect summaries to keep the demo focused on the move and the evidence inside it.
