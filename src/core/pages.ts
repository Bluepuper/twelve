import { groupStart } from './scales.js'
import type { Bucket, MinuteBar, Viewport } from './types.js'

const MINUTE = 60_000
const DAY = 1440 * MINUTE
const CAPACITY = 4

export type StoredMinute = MinuteBar & { stale: boolean }
export type Window = { first: number, end: number }
type Page = Window & {
  minutes: Map<number, StoredMinute>
  groups: Map<number, Map<number, Bucket>>
}

/** One recent window lives in Data. Each older page owns both its compact
 * rows and any aggregates actually read, so eviction releases them together. */
export class MinutePages {
  readonly #pages = new Map<number, Page>()
  #origin: number | null = null

  get size(): number { return this.#pages.size }
  get overCapacity(): boolean { return this.#pages.size > CAPACITY }

  /** The first recent opening anchors a fixed UTC grid. A rolling refresh
   * can move by a minute without changing a single archived page key. */
  anchor(first: number): void { this.#origin ??= groupStart(first, MINUTE) }

  boundary(time: number): number {
    const aligned = groupStart(time, MINUTE)
    return this.#origin === null ? aligned : this.#origin + Math.ceil((aligned - this.#origin) / DAY) * DAY
  }

  first(recent: number): number {
    for (const page of this.#pages.values()) recent = Math.min(recent, page.first)
    return recent
  }

  at(time: number): Page | undefined {
    return this.#pages.get(this.boundary(time + MINUTE))
  }

  /** Keep navigation in the loaded region containing the viewport. Other
   * regions can include the live day or a selection left behind by panning. */
  window(time: number, recent: Window): Window {
    if (this.#pages.size === 0) return recent
    const windows = [...this.#pages.values(), recent].sort((a, b) => a.first - b.first)
    let { first, end } = windows[0]!
    for (const next of windows.slice(1)) {
      if (groupStart(next.first, MINUTE) > end) {
        if (time < (end + next.first) / 2) break
        first = next.first
      }
      end = Math.max(end, next.end)
    }
    return { first, end }
  }

  add(end: number, bars: StoredMinute[]): void {
    this.anchor(end)
    this.#pages.set(end, {
      first: end - DAY, end,
      minutes: new Map(bars.map(bar => [bar.startMs, bar])),
      groups: new Map(),
    })
  }

  prune(view: Viewport, keep: Window[]): void {
    const center = view.leftMs + view.spanMs / 2
    const distance = (page: Page) => Math.abs(page.end - DAY / 2 - center)
    const nearest = [...this.#pages.values()].sort((a, b) => distance(a) - distance(b))
    for (const page of nearest.slice(CAPACITY)) {
      if (!keep.some(range => range.first < page.end && range.end > page.first)) this.#pages.delete(page.end)
    }
  }
}
