// Loaded in an isolated page after Playwright has attached. Count live
// resources, not registrations. Native DOM and heap counters are checked
// separately over CDP so the probes cannot mask detached charts.
import { init } from '../../dist/chart.js'
import { FOCUS, MINUTE, SERIES, correction } from '../fixtures/minutes.mjs'
import { openQuotes } from '../../demo/reference-feed.js'

function resources(weak) {
  const listeners = new Set(), observers = new Set(), captures = new Map()
  const frames = new Set(), sockets = new Set(), timers = new Set()
  const proto = EventTarget.prototype
  const add = proto.addEventListener, remove = proto.removeEventListener
  const same = (record, target, type, fn, opts) => record.target === target &&
    record.type === type && record.fn === fn && record.capture === (opts === true || !!opts?.capture)
  proto.addEventListener = function (type, fn, opts) {
    add.call(this, type, fn, opts)
    if (!fn || opts?.signal?.aborted || [...listeners].some(r => same(r, this, type, fn, opts))) return
    const record = { target: this, type, fn, capture: opts === true || !!opts?.capture }
    listeners.add(record)
    if (opts?.signal) add.call(opts.signal, 'abort', () => listeners.delete(record), { once: true })
  }
  proto.removeEventListener = function (type, fn, opts) {
    remove.call(this, type, fn, opts)
    for (const r of listeners) if (same(r, this, type, fn, opts)) listeners.delete(r)
  }
  for (const name of ['ResizeObserver', 'MutationObserver']) {
    window[name] = class TrackedObserver extends window[name] {
      observe(...args) {
        super.observe(...args)
        if (!observers.has(this)) weak.push(new WeakRef(this))
        observers.add(this)
      }
      disconnect() { super.disconnect(); observers.delete(this) }
    }
  }
  const { setPointerCapture, releasePointerCapture } = Element.prototype
  Element.prototype.setPointerCapture = function (id) {
    setPointerCapture.call(this, id)
    if (this.hasPointerCapture(id)) captures.set(id, this)
  }
  Element.prototype.releasePointerCapture = function (id) {
    releasePointerCapture.call(this, id)
    if (!this.hasPointerCapture(id)) captures.delete(id)
  }
  for (const [begin, end, active] of [['requestAnimationFrame', 'cancelAnimationFrame', frames],
    ['setTimeout', 'clearTimeout', timers], ['setInterval', 'clearInterval', timers]]) {
    const schedule = window[begin].bind(window), cancel = window[end].bind(window)
    window[begin] = (fn, ...options) => {
      const id = schedule((...args) => {
        if (begin !== 'setInterval') active.delete(id)
        return fn(...args)
      }, ...options)
      active.add(id)
      return id
    }
    window[end] = id => { active.delete(id); cancel(id) }
  }
  window.WebSocket = class TrackedSocket extends WebSocket {
    constructor(...args) {
      super(...args)
      sockets.add(this)
      weak.push(new WeakRef(this))
      add.call(this, 'close', () => sockets.delete(this), { once: true })
    }
    close(...args) {
      if (this.onmessage || this.onclose || this.onerror || this.onopen) throw new Error('Socket handlers still attached')
      super.close(...args)
    }
  }
  return () => ({
    nodes: document.querySelectorAll('*').length, listeners: listeners.size, observers: observers.size,
    captures: captures.size, frames: frames.size, sockets: sockets.size, timers: timers.size,
  })
}

export function startAudit() {
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const host = document.querySelector('main')
  const weak = []
  // Hosts can keep individual methods in a resize handler or cleanup queue.
  // Keep those methods alive through GC without retaining the chart object.
  const saved = []
  const count = resources(weak)
  let active, lateNotifications = 0
  async function mount() {
    const ready = Promise.withResolvers()
    let destroyed = false, disposals = 0, probes = 0, latest, history
    const notify = () => { if (destroyed) lateNotifications++ }
    function lateInputs() {
      probes += 3
      input.disconnected()
      input.push({ symbol: SERIES.symbol, epoch: history.epoch, seq: history.seq + 1,
        closedBeforeMs: history.closedBeforeMs, slot: correction() })
      if (input.setHistory(history)) throw new Error('Revoked history committed')
    }
    const chart = init(host, {
      timeframeMs: MINUTE,
      onDraw(m) { notify(); latest = m },
      onStatus: notify, onPinCleared: notify, onRangeChange: notify,
      onResync() { throw new Error('Unexpected resync') },
      onDestroy() {
        disposals++
        lateInputs() // The handle must already be invalid inside onDestroy.
        dispose()
      },
    })
    const input = chart.setSeries(SERIES)
    const dispose = openQuotes(SERIES, {
      endpoint: '/test-stream/' + SERIES.symbol,
      snapshot(s) {
        history = s
        if (input.setHistory(s)) ready.resolve()
        else ready.reject(new Error('History rejected'))
      },
      event: input.push,
      disconnected() { ready.reject(new Error('Socket disconnected')); input.disconnected() },
    })
    await ready.promise
    chart.setRange(FOCUS - 49 * MINUTE, FOCUS + MINUTE)
    chart.setEntryTiming(101, 99)
    chart.inspect(FOCUS, 101, 99)
    chart.pin()
    await frame()
    if (!host.querySelector('[data-pinned="true"][data-range="true"]') ||
      chart.getRange()?.coverage.priced !== 50) throw new Error('Expected both selections')
    const width = latest.width
    host.classList.add('narrow')
    chart.resize()
    await frame()
    if (width <= 320 || latest.width !== 320) throw new Error('Resize did not paint')
    const canvas = host.querySelector('canvas')
    const { resize, destroy } = chart
    saved.push(resize, destroy)
    weak.push(new WeakRef(chart), new WeakRef(notify), new WeakRef(canvas), new WeakRef(host.querySelector('.wc-strip')),
      new WeakRef(history.slots), new WeakRef(host.querySelector('.wc-range-summary')),
      new WeakRef(host.querySelector('.wc-entry-cell')))
    const box = canvas.getBoundingClientRect()
    active = async () => {
      chart.resize() // Destroy with a pending draw, capture and long-press timer.
      const before = count()
      destroyed = true
      chart.destroy()
      resize()
      destroy()
      const immediate = count()
      await frame()
      lateInputs()
      host.classList.remove('narrow')
      if (host.childNodes.length) throw new Error('Owned nodes still attached')
      return { before, immediate, disposals, probes }
    }
    return { x: box.x + 80, y: box.y + 50, id: 1 }
  }
  return {
    mount, count,
    async destroy() {
      const report = await active()
      active = undefined
      return report
    },
    async settled() {
      await frame()
      for (let i = 0; i < 30 && count().sockets; i++) await frame()
      return { after: count(), lateNotifications }
    },
    retained() {
      const alive = weak.filter(ref => ref.deref() !== undefined).length
      const checked = weak.length
      weak.length = 0
      saved.length = 0
      return { alive, checked }
    },
  }
}
