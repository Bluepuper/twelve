import { FOCUS, MINUTE, SECOND, SERIES, TIE, correction, minute } from '../fixtures/minutes.mjs'

const DAY = 86_400_000
const FRONTIER = FOCUS + MINUTE
const DEMO_START = Math.floor(TIE / 900_000) * 900_000 - 2 * 60 * MINUTE

// Evaluate the same synthetic price path at every UTC second, independently
// of how many clients or browser timers are running. Prices use integer ticks.
function price(i) {
  return 10_000 + Math.round(58 * Math.sin(i / 321) + 43 * Math.sin(i / 99)
    + 16 * Math.sin(i / 28) + 6 * Math.sin(i / 5) + 2 * Math.sin(i * 1.7))
}

function generate(startMs) {
  const i = (startMs - FRONTIER) / SECOND
  const open = i === 0 ? 10_030 : price(i)
  const close = price(i + 1)
  return {
    startMs, open: open / 100, close: close / 100,
    high: (Math.max(open, close) + 1 + Math.abs(i % 5)) / 100,
    low: (Math.min(open, close) - 1 - Math.abs(i % 7)) / 100,
    volume: 1 + Math.abs(i % 4),
  }
}

export function createReplay({ symbol = SERIES.symbol, epoch = '1', fromMs = DEMO_START } = {}) {
  if (!Number.isSafeInteger(fromMs) || fromMs % SECOND || fromMs > TIE || fromMs < FRONTIER - DAY) {
    throw new RangeError('Invalid replay start')
  }
  const history = new Map()
  for (let start = fromMs; start < TIE; start += SECOND) history.set(start, generate(start))
  for (const slot of [...minute(TIE), ...minute()]) history.set(slot.startMs, slot)

  let closedBeforeMs = FRONTIER
  let seq = 0
  let revision
  const cursor = () => ({ symbol, epoch, seq, closedBeforeMs })

  function mutate(slot) {
    seq++
    if (slot.startMs >= fromMs) history.set(slot.startMs, slot)
    return { ...cursor(), slot }
  }

  return {
    cursor,
    snapshot() {
      return { ...cursor(), fromMs, slots: Array.from(history.values(), slot => ({ ...slot })) }
    },
    advance() {
      const slot = generate(closedBeforeMs)
      closedBeforeMs += SECOND
      if (closedBeforeMs - fromMs > DAY) {
        history.delete(fromMs)
        fromMs += SECOND
      }
      const event = mutate(slot)
      return { ...event, slot: { ...slot } }
    },
    revise() {
      revision ??= mutate(correction())
      return { ...revision, slot: { ...revision.slot } }
    },
  }
}
