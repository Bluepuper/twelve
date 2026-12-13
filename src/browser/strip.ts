import { priceRange, priceY } from '../core/index.js'
import type { Detail, Evidence, Inspection } from '../core/index.js'
import { badge, bold, candle, clamp, font, gapBand, line, palette, surface } from './canvas.js'
import { price, slotBar } from './format.js'
import type { ChartTime } from './time.js'

export const sides = ['upper', 'lower'] as const
export type Side = typeof sides[number]
const shades = { upper: '#dcf6ef', lower: '#efe9ff' }

export function rank(order: Inspection, side: Side): string {
  return order.first === side ? '1' : order.first === 'unknown' ? '?' : '2'
}

/**
 * The strip is a projection of a complete evaluation. Focusing only crops the
 * horizontal domain. Both versions always contribute to the shared price scale.
 */
export function drawStrip(canvas: HTMLCanvasElement, dpr: number, detail: Detail, source: Evidence,
  base: number, tick: number, focus: number | null, zone: ChartTime, showLevelComparison: boolean): void {
  const s = surface(canvas, dpr)
  if (!s) return
  const { width, height, ctx } = s
  const { slots, inspection } = source
  const fmt = (p: number) => price(p, tick)
  const print = (t: number) => zone.clock(t, true, base % 1000 !== 0)
  const levels = showLevelComparison ? [detail.lower, detail.upper] : []
  const bounds = [...levels]
  for (const bar of [detail.now.bar, detail.seen?.bar]) {
    if (bar) bounds.push(bar.low, bar.high)
  }
  const high = Math.max(...bounds)
  const low = Math.min(...bounds)
  const range = bounds.length ? priceRange(low, high, tick) : null
  const axis = showLevelComparison ? levels : range ? [low, high] : []
  const gutter = Math.max(58, ...axis.map(p => Math.ceil(ctx.measureText(fmt(p)).width + 13)))
  const w = Math.max(1, width - gutter)
  const top = showLevelComparison ? 27 : 10
  const bottom = height - (showLevelComparison ? 45 : 25)
  const h = bottom - top
  const y = (p: number) => top + (range ? priceY(p, range, h) : 0)
  const count = focus === null ? slots.length : Math.min(11, slots.length)
  const first = focus === null ? 0 : clamp(Math.round((focus - detail.startMs) / base) - Math.floor(count / 2), 0, slots.length - count)
  const start = detail.startMs + base * first
  const pitch = w / count
  const x = (t: number) => (t - start) / base * pitch + pitch / 2
  const end = start + count * base
  const changes = new Set(detail.changes.map(c => c.startMs))
  const labelWidth = ctx.measureText(print(start)).width
  const labelRight = Math.min(w, width - ctx.measureText(zone.label).width - 12)
  const labels = Math.max(1, Math.floor(w / (labelWidth + 16)))
  const step = [1, 2, 3, 5, 10, 15, 30, 60, 90, 120, 180, 300, 450, 900, 1200, 1800, 3600, 7200]
    .find(n => n >= count / labels) ?? count
  ctx.font = font
  for (let i = 0; i < count; i += step) {
    const t = start + i * base
    const px = x(t)
    const label = print(t)
    if (i > 0 && (px < labelWidth * 1.5 + 12 || px + labelWidth / 2 > labelRight)) continue
    ctx.fillStyle = palette.axis
    const atEdge = i === 0 && px < labelWidth / 2
    ctx.textAlign = atEdge ? 'left' : 'center'
    ctx.fillText(label, atEdge ? 0 : px, height - 9)
    line(ctx, px, top, px, bottom, palette.grid)
  }
  ctx.textAlign = 'right'
  ctx.fillStyle = palette.axis
  ctx.fillText(zone.label, width - 3, height - 9)
  // Draw contiguous gaps as a single band, even if almost the entire
  // observed interval is missing from the quote stream.
  for (let i = first; i < first + count; i++) {
    const slot = slots[i]
    if (slotBar(slot)) continue
    const kind = 'missing' in slot ? 'missing' : 'empty'
    let last = i
    while (last + 1 < first + count && kind in slots[last + 1]) last++
    const left = x(slot.startMs) - pitch / 2
    const extent = Math.max(1.5, (last - i + 1) * pitch)
    if (kind === 'missing') gapBand(ctx, left, top, extent, h)
    else {
      ctx.fillStyle = '#edf0f5'
      ctx.fillRect(left, top, extent, h)
    }
    ctx.fillStyle = kind === 'missing' ? '#cc5245' : '#8995a8'
    ctx.fillRect(left, bottom - 3, extent, 3)
    i = last
  }
  if (showLevelComparison) {
    const upperY = y(detail.upper)
    const lowerY = y(detail.lower)
    const offset = Math.max(0, (17 - (lowerY - upperY)) / 2)
    const open = (detail.seen ?? detail.now).bar?.open
    if (open !== undefined) {
      const openY = y(open)
      line(ctx, 0, openY, w, openY, '#d4dce8')
      if (Math.min(openY - upperY, lowerY - openY) >= 16) {
        ctx.fillStyle = palette.axis
        ctx.fillText(fmt(open), width - 3, openY)
      }
    }
    for (const side of sides) {
      const py = y(detail[side])
      line(ctx, 0, py, w, py, palette[side], [5, 4])
      ctx.fillStyle = palette[side]
      ctx.fillText(fmt(detail[side]), width - 3, py + (side === 'upper' ? -offset : offset))
    }
  } else if (range) {
    ctx.fillStyle = palette.axis
    ctx.fillText(fmt(high), width - 3, y(high))
    if (y(low) - y(high) >= 16) ctx.fillText(fmt(low), width - 3, y(low))
  }
  ctx.save()
  ctx.beginPath()
  ctx.rect(0, top - 2, w, h + 4)
  ctx.clip()
  for (let i = first; i < first + count; i++) {
    const slot = slots[i]
    const px = x(slot.startMs)
    if (!slotBar(slot)) continue
    const down = slot.close < slot.open
    const tone = slot.close === slot.open ? '#74849d' : down ? palette.down : palette.up
    candle(s, px, y, pitch, slot, tone)
  }
  // Overlay markers after candles so one-second exceptions survive pixel collisions.
  for (const t of changes) {
    if (t < start || t >= end) continue
    const extent = Math.max(3, Math.min(46, pitch))
    ctx.fillStyle = '#ffbc434f'
    ctx.fillRect(x(t) - extent / 2, top - 1, extent, h + 2)
    ctx.fillStyle = '#bb6400'
    ctx.fillRect(x(t) - extent / 2, bottom - 3, extent, 4)
    const slot = slots[(t - detail.startMs) / base]
    if (slotBar(slot)) candle(s, x(t), y, pitch, slot, '#a45b00')
  }
  if (focus !== null) {
    const bw = Math.min(pitch, 48)
    ctx.strokeStyle = palette.accent
    ctx.strokeRect(x(focus) - bw / 2 + .5, top - .5, bw - 1, h + 1)
  }
  ctx.restore()

  if (!showLevelComparison) return
  for (const side of sides) {
    const hit = inspection[side]
    if (typeof hit === 'string' || hit.observedMs < start || hit.observedMs >= end) continue
    const slot = slots[(hit.observedMs - detail.startMs) / base]
    if (!slotBar(slot)) continue
    const px = x(hit.observedMs)
    const up = side === 'upper'
    const tip = y(up ? slot.high : slot.low)
    const cy = up ? 12 : bottom + 13
    const hue = palette[side]
    ctx.font = bold
    const text = rank(inspection, side) + '  ' + print(hit.observedMs)
    const bw = ctx.measureText(text).width + 18
    const bx = clamp(px, bw / 2, w - bw / 2)
    if (up) line(ctx, px, y(slot.high), px, y(slot.open), hue)
    else line(ctx, px, y(slot.low), px, y(slot.open), hue)
    line(ctx, px, tip, clamp(px, bx - bw / 2 + 6, bx + bw / 2 - 6), cy, hue)
    ctx.fillStyle = hue
    ctx.beginPath()
    ctx.arc(px, tip, 3.5, 0, 2 * Math.PI)
    ctx.fill()
    const firstHit = inspection.first === side
    badge(ctx, text, bx, cy, firstHit ? hue : shades[side], firstHit ? '#fff' : hue, bw)
  }
}
