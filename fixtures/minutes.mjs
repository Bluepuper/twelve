// Synthetic UTC fixture shared by the independent tests and the replay host.
export const MINUTE = 60_000
export const SECOND = 1_000
export const FOCUS = Date.UTC(2026, 0, 12, 10, 42)
export const TIE = FOCUS - MINUTE
export const SERIES = Object.freeze({ symbol: 'DEMO', baseMs: SECOND, tickSize: 0.01 })

export function minute(startMs = FOCUS) {
  return Array.from({ length: 60 }, (_, index) => ({
    startMs: startMs + index * SECOND,
    open: 100,
    high: index === 12 ? 101.40 : index === 59 ? 100.40 : 100.20,
    low: index === 36 ? 98.60 : startMs === TIE && index === 12 ? 99 : 99.80,
    close: index === 59 ? 100.30 : 100,
    volume: 1,
  }))
}

export function correction() {
  return { ...minute()[6], low: 98.90 }
}
