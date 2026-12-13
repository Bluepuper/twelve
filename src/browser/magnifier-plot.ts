import { priceRange, priceY, type MagnifiedCandle, type MagnifiedSecond } from '../core/index.js'
import { bold, candle, font, gapBand, line, palette, surface } from './canvas.js'
import type { ChartTime } from './time.js'

/** Use the entire canvas width for the same equal-sized slots as hit testing.
 * A missing or empty observation owns its space even at phone widths. */
export function drawMagnifier(canvas: HTMLCanvasElement, dpr: number, utc: ChartTime, tick: number,
  parent: MagnifiedCandle, seconds: MagnifiedSecond[] | null, active: number): void {
  const s = surface(canvas, dpr)
  if (!s) return
  const { ctx, width, height } = s
  const cells = seconds ? seconds.map(slot => ({
    startMs: slot.startMs, bar: 'open' in slot ? slot : null, high: false, low: false, partialStart: false,
    kind: 'empty' in slot ? 'empty' : 'pending' in slot ? 'pending' : 'missing' in slot ? 'missing'
      : 'expired' in slot ? 'expired' : 'complete',
  })) : parent.minutes
  const pitch = width / cells.length
  const top = seconds ? 4 : 17
  const bottom = height - (seconds ? 22 : 37)
  const h = bottom - top
  const bars = cells.flatMap(cell => cell.bar ?? [])
  const range = bars.length ? priceRange(Math.min(...bars.map(b => b.low)), Math.max(...bars.map(b => b.high)), tick) : null
  const y = (value: number) => top + priceY(value, range!, h)
  ctx.textAlign = 'center'
  for (let i = 0; i <= 2; i++) line(ctx, 0, top + i * h / 2, width, top + i * h / 2, palette.grid)
  ctx.fillStyle = '#edf3ff'
  ctx.fillRect(active * pitch, 0, pitch, height - 20)
  for (const [i, cell] of cells.entries()) {
    const { bar, kind } = cell
    const left = i * pitch
    const x = left + pitch / 2
    if (!bar) {
      if (kind === 'empty' || kind === 'pending') {
        ctx.fillStyle = '#edf0f5'
        ctx.fillRect(left, top, pitch, h)
      } else gapBand(ctx, left, top, pitch, h)
      ctx.fillStyle = kind === 'empty' || kind === 'pending' ? '#8995a8' : '#d76451'
      ctx.fillRect(left, bottom - 3, pitch, 3)
      continue
    }
    candle(s, x, y, pitch, bar, bar.close >= bar.open ? palette.up : palette.down, cell.partialStart)
    if (kind === 'partial') {
      ctx.fillStyle = '#bd730b'
      ctx.fillRect(left + 1, bottom - 3, pitch - 2, 3)
    }
    ctx.font = bold
    if (cell.high) {
      ctx.fillStyle = palette.upper
      ctx.fillText('H', x, 9)
    }
    if (cell.low) {
      ctx.fillStyle = palette.lower
      ctx.fillText('L', x, bottom + 9)
    }
  }
  const level = parent.level?.price
  if (!seconds && range && level !== undefined && level >= range.min && level <= range.max) {
    line(ctx, 0, y(level), width, y(level), palette.lower, [5, 3])
  }
  ctx.strokeStyle = palette.accent
  ctx.strokeRect(active * pitch + .5, .5, pitch - 1, height - 21)
  ctx.font = font
  ctx.fillStyle = palette.axis
  const labels = seconds ? [0, 20, 40, 59] : cells.length === 5 ? [0, 2, 4] : [0, 5, 10, 14]
  for (const i of labels) {
    const label = utc.clock(cells[i].startMs, !!seconds)
    const last = i === cells.length - 1
    if (i && !last && width < ctx.measureText(label).width * 5.7) continue
    ctx.textAlign = !i ? 'left' : last ? 'right' : 'center'
    ctx.fillText(label, !i ? 0 : last ? width : (i + .5) * pitch, height - 8)
  }
}
