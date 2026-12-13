import { priceFromTicks, ticks, type Data } from './data.js'
import { MINUTE } from './measure.js'
import { groupStart } from './scales.js'
import type { Change, Detail, Evidence, Hit, Inspection, Slot } from './types.js'

export function validateLevels(upper: number, lower: number, open: number, tickSize: number): void {
  const up = ticks(upper, tickSize)
  const down = ticks(lower, tickSize)
  const reference = ticks(open, tickSize)
  if (up === null || down === null || reference === null || down >= reference || up <= reference) {
    throw new RangeError('Choose tick-aligned prices on opposite sides of the open.')
  }
}

/** A later gap affects proof of a later touch, never proof of an earlier one. */
function evaluate(slots: readonly Slot[], upper: number, lower: number, tickSize: number,
  resolvedStarts?: ReadonlySet<number>): Inspection {
  let gap = false
  let foundOpen = false
  let provisionalOpen = false
  let up: Extract<Hit, object> | undefined
  let down: Extract<Hit, object> | undefined
  // Source prices were canonicalized on read. Compare levels in that same
  // representation instead of dividing exported decimal prices a second time.
  const highTicks = ticks(upper, tickSize)
  const lowTicks = ticks(lower, tickSize)
  if (highTicks === null || lowTicks === null) throw new RangeError('Levels must align with the price tick.')
  const highLevel = priceFromTicks(highTicks, tickSize)
  const lowLevel = priceFromTicks(lowTicks, tickSize)
  for (const slot of slots) {
    if ('missing' in slot) { gap = true; continue }
    if ('empty' in slot) continue
    // The provider can label all prices from a mid-minute join with :00.
    // An earlier crossing cannot be excluded from those prices alone.
    if (slot.partialStart && !resolvedStarts?.has(slot.startMs)) gap = true
    if (!foundOpen) {
      provisionalOpen = gap
      foundOpen = true
    }
    if (!up && slot.high >= highLevel) up = { observedMs: slot.startMs, firstProven: !gap }
    if (!down && slot.low <= lowLevel) down = { observedMs: slot.startMs, firstProven: !gap }
    if (up && down) break
  }
  const absent = gap ? 'unknown' : 'no-hit'
  const hits: Pick<Inspection, 'upper' | 'lower' | 'provisionalOpen'> = {
    upper: up ?? absent, lower: down ?? absent, provisionalOpen,
  }
  if (up && down && up.observedMs === down.observedMs && up.firstProven) {
    return { ...hits, first: 'unknown', reason: 'same-slot' }
  }
  if (up?.firstProven && (!down || up.observedMs < down.observedMs)) return { ...hits, first: 'upper' }
  if (down?.firstProven && (!up || down.observedMs < up.observedMs)) return { ...hits, first: 'lower' }
  if (gap) return { ...hits, first: 'unknown', reason: 'missing-coverage' }
  return { ...hits, first: 'neither' }
}

export function copyInspection(result: Inspection): Inspection {
  const { upper, lower } = result
  return {
    ...result,
    upper: typeof upper === 'object' ? { ...upper } : upper,
    lower: typeof lower === 'object' ? { ...lower } : lower,
  }
}

export function sameSlot(a: Slot, b: Slot): boolean {
  if ('empty' in a) return 'empty' in b
  if ('missing' in a) return 'missing' in b
  return 'open' in b && a.open === b.open && a.high === b.high && a.low === b.low
    && a.close === b.close && a.volume === b.volume && a.partialStart === b.partialStart
}

export function readEvidence(data: Data, startMs: number, endMs: number, upper: number, lower: number): Evidence {
  const slots: Slot[] = []
  let resolvedStarts: Set<number> | undefined
  const { baseMs, tickSize } = data.series
  for (let t = startMs; t < endMs; t += baseMs) {
    // A truncated left boundary is unavailable coverage, never verified empty.
    const slot = data.read(t) ?? { startMs: t, missing: true }
    // Preserve the received flag for slot comparisons. A backfill can
    // resolve it without editing the original quote a second time.
    if ('open' in slot && slot.partialStart && !data.liveBucket(groupStart(t, MINUTE), MINUTE)?.partialStart) {
      resolvedStarts ??= new Set()
      resolvedStarts.add(t)
    }
    slots.push(slot)
  }
  const bucket = data.liveBucket(startMs, endMs - startMs)
  const bar = bucket?.bar
  const evidence: Evidence = {
    slots, bar: bar ? { ...bar } : null, cursor: { ...data.cursor! },
    inspection: evaluate(slots, upper, lower, tickSize, resolvedStarts),
  }
  if (resolvedStarts) evidence.resolvedStarts = resolvedStarts
  if (bucket?.partialStart) evidence.partialStart = true
  return evidence
}

export function refresh(data: Data, detail: Detail): Detail {
  const { startMs, endMs, upper, lower, seen } = detail
  const now = readEvidence(data, startMs, endMs, upper, lower)
  const changes: Change[] = []
  if (seen) {
    seen.slots.forEach((before, i) => {
      const after = now.slots[i]!
      if (!sameSlot(before, after)) changes.push({ startMs: before.startMs, before, after })
    })
  }
  return { ...detail, now, changes }
}

export function reevaluate(detail: Detail, upper: number, lower: number, tickSize: number): Detail {
  const update = (source: Evidence): Evidence => ({
    ...source, inspection: evaluate(source.slots, upper, lower, tickSize, source.resolvedStarts),
  })
  return { ...detail, upper, lower, seen: detail.seen && update(detail.seen), now: update(detail.now) }
}
