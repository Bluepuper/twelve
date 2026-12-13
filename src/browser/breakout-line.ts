import { timeX, type BreakoutAttempt, type ChartState } from '../core/index.js'
import { clamp, line, palette } from './canvas.js'

type Marker = { x: number, attempt: BreakoutAttempt }
export type LineHit = { offset: number, startMs: number | null }
const minute = 60_000
const { lower, upper } = palette

function marker(ctx: CanvasRenderingContext2D, { x, attempt }: Marker, y: number, r: number, selected: boolean): void {
  const { outcome } = attempt
  const color = outcome === 'held' ? upper : outcome === 'unknown' || outcome === 'pending' ? '#935400' : lower
  if (selected) {
    ctx.beginPath()
    ctx.arc(x, y, r + 3, 0, Math.PI * 2)
    ctx.fillStyle = 'white'
    ctx.fill()
    ctx.strokeStyle = color
    ctx.lineWidth = 1.5
    ctx.stroke()
  }
  ctx.beginPath()
  ctx.arc(x, y, r, 0, Math.PI * 2)
  const outline = outcome === 'unconfirmed'
  ctx.fillStyle = outline ? 'white' : color
  ctx.fill()
  ctx.strokeStyle = outline ? color : 'white'
  ctx.lineWidth = outline ? 1.7 : 1
  ctx.stroke()
  if (r < 4 || outline || outcome === 'failed') return
  ctx.fillStyle = 'white'
  ctx.font = 'bold 9px sans-serif'
  ctx.fillText(outcome === 'held' ? '✓' : outcome === 'pending' ? '…' : '?', x, y + .5)
}

/** Hit test the painted minute centers even when the displayed bars span
 * several minutes. An attempt never represents a particular observed second. */
export class BreakoutLine {
  private y = -Infinity
  private markers: Marker[] = []

  reset(): void {
    this.y = -Infinity
    this.markers.length = 0
  }

  hit(x: number, y: number, touch: boolean): LineHit | null {
    const offset = y - this.y
    if (Math.abs(offset) > (touch ? 15 : 8)) return null
    let nearest = touch ? 18 : 9
    let startMs: number | null = null
    for (const point of this.markers) {
      const distance = Math.abs(x - point.x)
      if (distance > nearest) continue
      startMs = point.attempt.startMs
      nearest = distance
    }
    return { startMs, offset }
  }

  draw(ctx: CanvasRenderingContext2D, state: ChartState, y: number, width: number, height: number): void {
    const result = state.breakout
    if (!result || y < 0 || y > height) return
    this.y = y
    ctx.save()
    ctx.lineWidth = 3.5
    line(ctx, 0, y, width, y, '#ffffffb5')
    ctx.lineWidth = 1.8
    line(ctx, 0, y, width, y, lower, [7, 4])
    if (state.timeframeMs >= minute) {
      const view = state.viewport
      const { attempts } = result
      const radius = clamp(.36 * minute * width / view.spanMs, 2.2, 5)
      let first = 0, end = attempts.length
      while (first < end) {
        const mid = (first + end) >> 1
        if (attempts[mid].startMs + minute / 2 < view.leftMs) first = mid + 1
        else end = mid
      }
      let selected: Marker | undefined
      for (let i = first; i < attempts.length; i++) {
        const attempt = attempts[i]
        const x = timeX(attempt.startMs + minute / 2, view, width)
        if (x >= width) break
        const point = { x, attempt }
        this.markers.push(point)
        if (attempt.startMs === state.breakoutSelectionMs) selected = point
        else marker(ctx, point, y, radius, false)
      }
      if (selected) marker(ctx, selected, y, Math.max(4, radius), true)
    }
    ctx.restore()
  }
}
