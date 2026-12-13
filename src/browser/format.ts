import type { Bar, Coverage, Slot, VolumeSummary } from '../core/index.js'

export function clock(time: number, seconds = false, millis = false): string {
  const t = new Date(time).toISOString()
  return t.slice(11, millis ? 23 : seconds ? 19 : 16)
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function dayLabel(time: number): string {
  const date = new Date(time)
  return date.getUTCDate() + ' ' + months[date.getUTCMonth()]
}

export function earlierDay(time: number, frontier: number): boolean {
  return Math.floor(time / 86_400_000) < Math.floor((frontier - 1) / 86_400_000)
}

export function duration(ms: number): string {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return ms / 3_600_000 + 'h'
  return ms % 60_000 === 0 ? ms / 60_000 + 'm' : ms % 1000 === 0 ? ms / 1000 + 's' : ms + 'ms'
}

export function interval(start: number, end: number, reference?: number): string {
  const day = (t: number) => new Date(t).toISOString().slice(0, 10)
  const dates = day(start) !== day(end)
  const seconds = end - start < 60_000
  const label = (t: number) => (dates ? day(t) + ' ' : '') + clock(t, seconds || t % 60_000 !== 0, t % 1000 !== 0)
  const prefix = !dates && reference !== undefined && earlierDay(start, reference) ? dayLabel(start) + ' ' : ''
  return prefix + label(start) + '–' + label(end) + ' UTC'
}

export function volumeText(volume: VolumeSummary, expected: number): string {
  const name = volume.unit === 'quotes' ? 'Quotes' : 'Volume'
  if (volume.value === null) return name + ' unavailable'
  const value = volume.value.toLocaleString('en-US', { maximumFractionDigits: 15 })
  const coverage = expected > 0 ? ' (' + volume.minutes + '/' + expected + 'm)' : ''
  return name + ' ' + value + (volume.partial ? ' · Partial' + coverage : '')
}

export function coverageNotes(c: Coverage): string {
  return (['missing', 'empty', 'partial', 'forming', 'expired'] as const)
    .filter(key => c[key]).map(key => c[key] + ' ' + (key === 'empty' ? 'verified empty' : key)).join(' · ')
}

export function precision(tick: number): number {
  const [base, exponent = '0'] = tick.toString().split('e')
  return Math.max(0, (base.split('.')[1]?.length ?? 0) - Number(exponent))
}

export const price = (n: number, tick: number) => n.toFixed(Math.min(100, precision(tick)))
export const slotBar = (slot: Slot): slot is Slot & Bar => 'open' in slot

/** DOM helpers accept text, never provider-supplied markup. */
export function el<K extends keyof HTMLElementTagNameMap>(host: Element, tag: K,
  cls = '', text = ''): HTMLElementTagNameMap[K] {
  const node = host.ownerDocument.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  host.append(node)
  return node
}

export function button(host: Element, action: string, text: string, label = ''): HTMLButtonElement {
  const control = el(host, 'button', 'wc-btn', text)
  control.type = 'button'
  control.dataset.action = action
  if (label) control.setAttribute('aria-label', label)
  return control
}

export function setText(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value
}

export function pressed(node: HTMLElement, selected: boolean): void {
  const value = String(selected)
  if (node.getAttribute('aria-pressed') !== value) node.setAttribute('aria-pressed', value)
}
