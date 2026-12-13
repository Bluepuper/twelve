import type { UtcOffset } from '../core/index.js'

const day = 86_400_000
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n: number) => String(n).padStart(2, '0')

function minutesOf(offset: UtcOffset): number {
  const minutes = offset === 'local' ? -new Date().getTimezoneOffset() : offset
  return Number.isInteger(minutes) && minutes >= -720 && minutes <= 840 ? minutes : 0
}

/** The zone suffix used in the chart, including fractional hours. */
export function utcOffsetLabel(offset: UtcOffset = 0): string {
  const minutes = minutesOf(offset)
  if (!minutes) return 'UTC'
  const n = Math.abs(minutes)
  return 'UTC' + (minutes < 0 ? '-' : '+') + pad(Math.floor(n / 60)) + ':' + pad(n % 60)
}

// A valid UTC timestamp plus a display offset can just exceed Date's limits.
// The Gregorian calendar repeats every 400 years, so retain the month and day.
function calendar(ms: number): Date {
  return new Date(Math.abs(ms) <= 8.64e15 ? ms : ms - Math.sign(ms) * 146_097 * day)
}

/** One immutable display projection. Every argument remains a UTC instant. */
export class ChartTime {
  readonly minutes: number
  readonly label: string
  private readonly shift: number

  constructor(offset: UtcOffset = 0) {
    this.minutes = minutesOf(offset)
    this.shift = this.minutes * 60_000
    this.label = utcOffsetLabel(this.minutes)
  }

  clock(time: number, seconds = false, millis = false): string {
    const t = new Date((time + this.shift) % day).toISOString()
    return t.slice(11, millis ? 23 : seconds ? 19 : 16)
  }

  dayLabel(time: number): string {
    const date = calendar(time + this.shift)
    return date.getUTCDate() + ' ' + months[date.getUTCMonth()]
  }

  dayNumber(time: number): number {
    return Math.floor((time + this.shift) / day)
  }

  earlierDay(time: number, frontier: number): boolean {
    return this.dayNumber(time) < this.dayNumber(frontier - 1)
  }

  date(time: number): string {
    const ms = time + this.shift
    const date = calendar(ms)
    const iso = date.toISOString().split('T')[0]
    if (Math.abs(ms) <= 8.64e15) return iso
    const year = date.getUTCFullYear() + Math.sign(ms) * 400
    return (year > 0 ? '+' : '') + year + iso.slice(7)
  }

  iso(time: number): string {
    return this.date(time) + 'T' + this.clock(time, true, true) + (this.minutes ? this.label.slice(3) : 'Z')
  }

  interval(start: number, end: number, reference?: number): string {
    const dates = this.dayNumber(start) !== this.dayNumber(end)
    const seconds = end - start < 60_000
    const label = (t: number) => (dates ? this.date(t) + ' ' : '') +
      this.clock(t, seconds || t % 60_000 !== 0, t % 1000 !== 0)
    const prefix = !dates && reference !== undefined && this.earlierDay(start, reference) ? this.dayLabel(start) + ' ' : ''
    return prefix + label(start) + '–' + label(end) + ' ' + this.label
  }
}

/** Format a host timestamp with the same date, clock and suffix as the chart. */
export function formatTimestamp(timeMs: number, offset: UtcOffset = 0): string {
  const zone = new ChartTime(offset)
  return zone.date(timeMs) + ' · ' + zone.clock(timeMs, true) + ' ' + zone.label
}
