import type { Bar } from '../core/index.js'

export const font = '12px ui-monospace, "SF Mono", Menlo, Consolas, monospace'
export const bold = '600 ' + font
export const palette = {
  grid: '#e9edf4', axis: '#5b687c', ink: '#242f43', accent: '#2364ed',
  up: '#049477', down: '#ed4e5c', partial: '#a35b00', upper: '#08796e', lower: '#7047be',
}

export type Point = { x: number, y: number }

export function canvasPoint(canvas: HTMLCanvasElement, event: MouseEvent): Point {
  const rect = canvas.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

/** Size in logical pixels. The actual ratio also handles fractional device scales. */
export function surface(canvas: HTMLCanvasElement, dpr: number,
  { width, height }: { width: number, height: number } = canvas.getBoundingClientRect()) {
  if (!(width && height)) return null
  const w = Math.max(1, Math.round(width * dpr))
  const h = Math.max(1, Math.round(height * dpr))
  if (canvas.width !== w) canvas.width = w
  if (canvas.height !== h) canvas.height = h
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(w / width, 0, 0, h / height, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.textBaseline = 'middle'
  ctx.font = font
  return { ctx, width, height, dpr }
}

export type Surface = NonNullable<ReturnType<typeof surface>>

export function line(ctx: CanvasRenderingContext2D, x: number, y: number,
  endX: number, endY: number, color: string, dash?: number[]): void {
  ctx.beginPath()
  ctx.strokeStyle = color
  if (dash) ctx.setLineDash(dash)
  ctx.moveTo(x, y)
  ctx.lineTo(endX, endY)
  ctx.stroke()
  if (dash) ctx.setLineDash([])
}

export const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(n, hi))

export function badge(ctx: CanvasRenderingContext2D, text: string, x: number, y: number,
  bg: string, fg: string, width = ctx.measureText(text).width + 16, height = 23): void {
  ctx.fillStyle = bg
  ctx.beginPath()
  ctx.roundRect(x - width / 2, y - height / 2, width, height, 5)
  ctx.fill()
  ctx.textAlign = 'center'
  ctx.fillStyle = fg
  ctx.fillText(text, x, y + .5)
}

/** Mark an unobserved interval without implying a price path across it. */
export function gapBand(ctx: CanvasRenderingContext2D, x: number, y: number,
  width: number, height: number): void {
  ctx.fillStyle = '#fff4ef'
  ctx.fillRect(x, y, width, height)
  if (width < 7) return
  ctx.save()
  ctx.beginPath()
  ctx.rect(x, y, width, height)
  ctx.clip()
  ctx.beginPath()
  ctx.strokeStyle = '#f7dcd0'
  for (let i = -height; i < width; i += 9) {
    ctx.moveTo(x + i, y + height)
    ctx.lineTo(x + i + height, y)
  }
  ctx.stroke()
  ctx.restore()
}

/** Align wick centers and body edges to whole backing pixels, including dojis. */
export function candle(s: Surface, x: number, projectY: (v: number) => number, pitch: number,
  bar: Bar, fill: string, partialStart = false): void {
  const { ctx, dpr } = s
  const snap = (n: number) => Math.round(n * dpr) / dpr
  const top = snap(projectY(bar.high))
  const bottom = snap(projectY(bar.low))
  const close = snap(projectY(bar.close))
  if (partialStart) {
    // The first received quote cannot establish direction. A right-hand
    // tick shows the last price even when the observed range is flat.
    const stroke = Math.max(1 / dpr, snap(Math.min(2, pitch / 3)))
    const left = snap(x - stroke / 2)
    const right = snap(x + Math.min(12, pitch * .42))
    ctx.fillStyle = palette.partial
    ctx.fillRect(left, top, stroke, bottom - top)
    ctx.fillRect(left, snap(close - stroke / 2), Math.max(stroke, right - left), stroke)
    return
  }
  const wick = Math.max(1 / dpr, snap(Math.min(1.6, pitch / 8)))
  const width = Math.max(wick, snap(Math.min(34, pitch * .66)))
  const open = snap(projectY(bar.open))
  ctx.fillStyle = fill
  ctx.fillRect(snap(x - wick / 2), top, wick, Math.max(wick, bottom - top))
  ctx.fillRect(snap(x - width / 2), Math.min(open, close), width, Math.max(wick, Math.abs(open - close)))
}
