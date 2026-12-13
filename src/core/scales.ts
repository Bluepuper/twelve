import type { Range, RangeSummary, Viewport } from './types.js'

export function timeX(t: number, view: Viewport, width: number): number {
  return (t - view.leftMs) * width / view.spanMs
}

export function xTime(x: number, view: Viewport, width: number): number {
  return view.leftMs + x * view.spanMs / width
}

export function priceY(price: number, range: Range, height: number): number {
  return height * (range.max - price) / (range.max - range.min)
}

export function yPrice(y: number, range: Range, height: number): number {
  return range.max - y * (range.max - range.min) / height
}

export function priceRange(low: number, high: number, tickSize: number): Range {
  const padding = Math.max(2 * tickSize, (high - low) * 0.08)
  return { min: low - padding, max: high + padding }
}

/** A 1/2/5 multiple of the tick size, with room for labels in logical pixels. */
export function priceStep(range: Range, height: number, tickSize: number, labelHeight = 44): number {
  const ticks = Math.max(1, (range.max - range.min) * labelHeight / Math.max(1, height) / tickSize)
  const unit = 10 ** Math.floor(Math.log10(ticks))
  const fraction = ticks / unit
  const multiple = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10
  return tickSize * unit * multiple
}

export function groupStart(t: number, duration: number): number {
  return Math.floor(t / duration) * duration
}

/** Reserve one forming candle and two blank intervals at the live edge. */
export function clampView(view: Viewport, timeframe: number, first: number, frontier: number): Viewport {
  const minLeft = groupStart(first, timeframe)
  const right = groupStart(frontier, timeframe) + 3 * timeframe
  const spanMs = Math.max(6 * timeframe, Math.min(view.spanMs, right - minLeft))
  const maxLeft = right - spanMs
  const leftMs = view.following ? maxLeft : Math.min(maxLeft, Math.max(minLeft, view.leftMs))
  return { leftMs, spanMs, following: view.following }
}

export function zoomView(view: Viewport, timeframe: number, first: number, frontier: number,
  oldX: number, newX: number, factor: number, width: number): Viewport {
  const anchor = xTime(oldX, view, width)
  const { spanMs } = clampView({ ...view, spanMs: view.spanMs * factor }, timeframe, first, frontier)
  return clampView({ leftMs: anchor - newX * spanMs / width, spanMs, following: false }, timeframe, first, frontier)
}

/** A measured interval has fixed edges and no live-edge padding. Offsets
 * are fractions of the plot width, so the view also survives a resize. */
export function rangeView(range: RangeSummary, view?: Viewport, factor = 1, from = .5, to = from): Viewport {
  const { startMs, endMs } = range
  const length = endMs - startMs
  if (!view) return { leftMs: startMs, spanMs: length, following: false }
  const spanMs = Math.min(length, Math.max(3 * 60_000, view.spanMs * factor))
  const left = xTime(from, view, 1) - to * spanMs
  return { leftMs: Math.max(startMs, Math.min(left, endMs - spanMs)), spanMs, following: false }
}

/** Keep the current zoom whenever the requested minute(s) fit together. */
export function revealMinutes(range: RangeSummary, view: Viewport, first: number, last = first): Viewport {
  const end = last + 60_000
  if (first >= view.leftMs && end <= view.leftMs + view.spanMs) return view
  const spanMs = Math.max(view.spanMs, end - first)
  return rangeView(range, { leftMs: (first + end - spanMs) / 2, spanMs, following: false })
}
