import { randomUUID } from 'node:crypto'

const SECOND = 1000
const DAY = 86_400_000
export const SYMBOL = 'BTC/USD'

export function readPrice(value) {
  // Shift the decimal before rounding, including e.g. 100.005 -> 100.01.
  const cents = Math.round(Number(String(value) + 'e2'))
  if (Number.isSafeInteger(cents) && cents > 0) return cents / 100
}

// Keep only the fields we use. Neither provider metadata nor error messages
// belong in the browser protocol. Twelve Data timestamps are UNIX seconds.
export function readQuote({ symbol, timestamp, price }, now = Date.now()) {
  if (symbol !== SYMBOL || !Number.isSafeInteger(timestamp) || timestamp < 1_230_768_000
      || timestamp > now / SECOND + 300 || !Number.isFinite(price) || price < 0.005) return
  const rounded = readPrice(price)
  if (rounded === undefined) return
  return { type: 'quote', timestampMs: timestamp * SECOND, price: rounded }
}

function observe(bar, startMs, price) {
  // Volume here counts received quote messages, never units traded. There
  // is no exchange sequence or trade ID to establish a unique trade count.
  if (!bar) return { startMs, open: price, high: price, low: price, close: price, volume: 1 }
  return { startMs, open: bar.open, high: Math.max(bar.high, price),
    low: Math.min(bar.low, price), close: price, volume: bar.volume + 1 }
}

// A single local epoch and sequence cover *our* closed observations only.
// Nothing advances the frontier except a newer provider timestamp. Retain
// this window through upstream reconnects and make unobserved seconds gaps.
export function createObservations() {
  const epoch = randomUUID()
  const closed = new Map()
  let pending, fromMs, latest
  let seq = 0
  const cursor = () => ({ symbol: SYMBOL, epoch, seq, closedBeforeMs: pending.startMs })

  function push(quote) {
    const { timestampMs: t, price } = quote
    if (!pending) {
      fromMs = t
      latest = quote
      pending = observe(undefined, t, price)
      return
    }
    if (t < fromMs) return
    if (t >= pending.startMs) latest = quote
    if (t === pending.startMs) {
      pending = observe(pending, t, price)
      return
    }
    let slot
    if (t < pending.startMs) {
      // A late quote revises the complete slot, including a previously
      // skipped second. It does not move the frontier or last quote back.
      slot = observe(closed.get(t), t, price)
    } else {
      slot = pending
      pending = observe(undefined, t, price)
      const first = Math.max(fromMs, t - DAY)
      // Work is bounded by one day even after a long disconnect.
      for (let time = fromMs; time < Math.min(first, slot.startMs); time += SECOND) closed.delete(time)
      fromMs = first
    }
    if (slot.startMs >= fromMs) closed.set(slot.startMs, slot)
    seq++
    return { ...cursor(), slot }
  }

  function snapshot({ compact = false } = {}) {
    if (!seq) return
    const range = { ...cursor(), fromMs }
    const missingCount = (range.closedBeforeMs - fromMs) / SECOND - closed.size
    // For a long, sparse window the range and count account for every
    // omitted second. Late observations can appear in map insertion order.
    if (compact && missingCount > 60 && missingCount >= closed.size) {
      return { ...range, encoding: 'sparse-v1', missingCount, observed: [...closed.values()] }
    }
    const slots = []
    for (let startMs = fromMs; startMs < pending.startMs; startMs += SECOND) {
      slots.push(closed.get(startMs) ?? { startMs, missing: true })
    }
    return { ...range, slots }
  }

  return { push, cursor, snapshot, latest: () => latest }
}
