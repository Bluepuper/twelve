import type { ChartOptions, UtcOffset } from '../core/index.js'
import { el, setText } from './format.js'
import { ChartTime, utcOffsetLabel } from './time.js'

// Whole hours from UTC-12 to UTC+14, plus fractional standard and summer offsets.
const offsets = [
  ...Array.from({ length: 27 }, (_, i) => (i - 12) * 60),
  -570, -210, -150, 210, 270, 330, 345, 390, 525, 570, 630, 765, 825,
]

export function timeZonePicker(host: HTMLElement, options: ChartOptions, signal: AbortSignal, request: () => void) {
  const control = el(host, 'label', 'wc-zone-control')
  const select = el(control, 'select', 'wc-timezone')
  select.setAttribute('aria-label', 'Chart time zone')
  select.autocomplete = 'off'
  const value = el(control, 'span', 'wc-zone-value')
  value.setAttribute('aria-hidden', 'true')
  const local = el(select, 'option')
  local.value = 'local'
  let zone = new ChartTime(options.utcOffsetMinutes)
  let choice: UtcOffset = options.utcOffsetMinutes === 'local' ? 'local' : zone.minutes
  const choices = new Set(offsets)
  choices.add(zone.minutes)
  for (const minutes of [...choices].sort((a, b) => a - b)) {
    const option = el(select, 'option', '', utcOffsetLabel(minutes))
    option.value = String(minutes)
  }
  select.value = String(choice)
  function refresh(repaint: boolean): void {
    setText(local, 'Local (' + utcOffsetLabel('local') + ')')
    const offset = select.value === 'local' ? 'local' : Number(select.value)
    const next = new ChartTime(offset)
    setText(value, next.label)
    select.title = 'Chart time zone · ' + (offset === 'local' ? local.textContent : next.label)
    if (choice === offset && zone.minutes === next.minutes) return
    choice = offset
    zone = next
    if (repaint) request()
    options.onUtcOffsetChange?.(choice)
  }
  const update = () => refresh(true)
  update()
  select.addEventListener('change', update, { signal })
  select.addEventListener('focus', update, { signal })
  host.ownerDocument.defaultView!.addEventListener('focus', update, { signal })
  return {
    control,
    read(): ChartTime {
      // A device offset can change while a live chart stays in the foreground.
      if (choice === 'local' && -new Date().getTimezoneOffset() !== zone.minutes) refresh(false)
      return zone
    },
  }
}
