# What happened inside the move?

Documented chart workflows and user reports informed how the BTC/USD chart measures a price move and inspects the observations within it.

## A flat return can hide a decline

Matching opening and closing prices yield a flat return. The closes between those endpoints can still reveal a drawdown. Showing both measurements lets the viewer find the intervals that explain the move.

[TradingView’s date and price range tools](https://www.tradingview.com/support/solutions/43000516996-date-and-price-range-drawing-tools/) use two anchors and shading to show distance in time or price. Available statistics include bar count, elapsed time, percentage change and volume. The direct manipulation works well. For this chart we anchor the measurement in UTC and use the data at those times to supply the prices. Redrawing at 15m preserves the exact minute boundaries, even when either falls partway through a displayed candle. We keep a single measurement, label price coverage and let people jump to the actual closes behind drawdown and recovery.

[TradingView’s intrabar example](https://www.tradingview.com/pine-script-docs/faq/times-dates-and-sessions/#how-can-i-track-highs-and-lows-for-periods-within-a-bar) uses finer data to measure a period whose boundary falls inside a larger bar. Here, the retained minute series answers the range question at every chart resolution. Measuring drawdown on the visible bars would change the answer with zoom. Using the highest high and lowest low could also put the low before the high. Chronological closes give a repeatable measure and an explicit resolution. They can miss declines within a minute, which is why the inspector and observed extrema matter.

## Which came first?

A minute’s high and low can cross two levels with either order of events. Finer observations let a viewer investigate the order when the feed supplies enough evidence.

- [Bar Magnifier](https://www.tradingview.com/support/solutions/43000669285-what-is-bar-magnifier-backtesting-mode/) uses smaller bars to simulate strategy fills. Its table specifies ten-second bars for a one-minute chart. Both levels could be reached in the same ten-second bar.
- Pine’s [`request.security_lower_tf()`](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/) gives scripts the available intrabars in time order. Coverage varies, and some intervals may have no trades. A script can build its own analysis.

The inspector accepts a candle or a gap. Twelve Data’s minute history supports prices before the first quote. A closed candle with quote observations can show which slot reached each level first when coverage supports the comparison. If both levels first appear in the same second or missing observations could reverse the result, the inspector shows **Order unknown** and gives the reason. Several prices can share one provider timestamp. A second without quotes can reflect quiet delivery, and even a covered second cannot establish the order within it or prove a fill. [Twelve Data time series](https://twelvedata.com/docs/market-data/time-series) · [Recorded BTC/USD observations](../evidence/history/README.md)

## As seen

An exchange or broker can revise a bar after it closes. TradingView’s [repainting guide](https://www.tradingview.com/pine-script-docs/concepts/repainting/) explains why a refresh can reveal different historical prices. On [Alpaca’s stock stream](https://docs.alpaca.markets/us/docs/real-time-stock-pricing-data#updated-bars-updatedbars), a late trade can trigger a revised minute bar carrying the original minute’s timestamp. Each feed determines which finer observations are available.

Pin one candle’s observed seconds, coverage and chosen levels. After a correction or backfill, toggle between **As seen** and **Now** by tap, click or keyboard. Shared axes hold prices in place. The latest accepted change is available even on a candle the viewer never pinned. A second change can replace that short record while the pin still answers “what did I see when I decided?” Each affected retained candle needs just its latest change. The active pin also keeps its baseline and the latest change to its observed slots, so a published price refresh cannot mask a quote correction. A recovery snapshot cannot establish the order of edits learned together.

A late quote can change which level was reached first even if the displayed minute’s OHLC remains unchanged. A backfill can also supply enough evidence to resolve a previously unknown answer.

## Lessons for the chart engine

TradingView’s two embeddable libraries have separate data contracts. The remaining tools offer useful design precedents. The chart uses TypeScript and Canvas directly.

| Reference | Documented behavior and design consequence |
| --- | --- |
| TradingView Advanced Charts | [Streaming](https://www.tradingview.com/charting-library-docs/latest/connecting_data/datafeed-api/required-methods/) replaces the latest bar or appends. Historical changes require a cache reset and reload. [Reconnection and gaps](https://www.tradingview.com/charting-library-docs/latest/connecting_data/Datafeed-Issues/) need integration choices. Reconcile overlapping history by timestamp and keep the pin intact. |
| TradingView Lightweight Charts | [Historical updates](https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ISeriesApi#update) can revise earlier points. A [v5.0.6 report](https://github.com/tradingview/lightweight-charts/issues/1875) describes viewport jumps during updates. The project later [addressed jumps during a drag](https://github.com/tradingview/lightweight-charts/pull/2157). Test incoming updates while the pointer is down. |
| Highcharts Stock | [Ordinal spacing](https://api.highcharts.com/highstock/xAxis.ordinal) compresses missing time. [Pixel-based grouping](https://www.highcharts.com/docs/stock/data-grouping) combines OHLC values. Use grouped values for drawing and original seconds for analysis. |
| amCharts Stock | A [gapless axis](https://docs.amcharts.com/v5/charts/xy-chart/axes/gapless-date-axis/) removes empty periods. Preserve elapsed time in the inspector so a missing second remains visible. |
| Apache ECharts | [Dynamic updates](https://echarts.apache.org/handbook/en/how-to/data/dynamic-data/) use option diffs. [Inside zoom](https://github.com/apache/echarts-doc/blob/master/en/option/component/data-zoom-inside.md) handles wheel, drag and touch. Keep the user’s viewport independent of incoming data. |
| [uPlot](https://github.com/leeoniya/uPlot) | Canvas and cursor synchronization coexist with application-owned aggregation and plugin-based panning. Budget explicitly for both gestures and data processing. |
| [D3 Zoom](https://d3js.org/d3-zoom) | Bounded transforms work with Canvas. Keep the time under the pointer or pinch midpoint stable while zooming. |

## A strong alternative to defer

TradingView’s [same-percentage comparison](https://www.tradingview.com/support/solutions/43000543053-compare-see-how-symbols-perform-side-by-side/) rebases on pan or zoom. [One user requested](https://www.reddit.com/r/TradingView/comments/vj1lxp) a fixed starting point, and [a community script](https://www.tradingview.com/script/QYqv9jdz-PPP-Info-Table-Anchor-Corr-Alpha-Beta-v3/) demonstrates anchored benchmarks. Pinning a common start across symbols would help, but it introduces baseline selection and missing-data choices for each series. A range and a candle can share the same accepted evidence.
