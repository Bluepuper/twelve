import { init } from '../../dist/chart.js'
import { FOCUS, MINUTE, SERIES } from '../../fixtures/minutes.mjs'
import { openFeed } from '../../demo/reference-feed.js'

const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const round = n => Math.round(n * 1000) / 1000

function summary(values) {
  if (!values.length) throw new Error('No samples were recorded')
  const times = values.toSorted((a, b) => a - b)
  return { count: times.length, p95: round(times[Math.ceil(times.length * .95) - 1]), max: round(times.at(-1)) }
}

function mount(symbol, timeframeMs) {
  const host = document.querySelector('main').appendChild(document.createElement('section'))
  const series = { ...SERIES, symbol }
  const session = crypto.randomUUID()
  const ready = Promise.withResolvers()
  let sample, latest, error, totalDraws = 0
  function fail(reason) {
    error = new Error(reason + ' for ' + symbol)
    ready.reject(error)
  }
  const chart = init(host, {
    timeframeMs,
    onResync() { fail('Feed interruption') },
    onDestroy() { dispose() },
    onDraw(stats) {
      if (stats.frontierMs === null) return
      latest = stats
      totalDraws++
      ready.resolve()
      if (!sample) return
      sample.draws.push(stats.endTime - stats.startTime)
      sample.leftMin = Math.min(sample.leftMin, stats.leftMs)
      sample.leftMax = Math.max(sample.leftMax, stats.leftMs)
      sample.spanMin = Math.min(sample.spanMin, stats.spanMs)
      sample.spanMax = Math.max(sample.spanMax, stats.spanMs)
      if (sample.live && stats.following) {
        while (sample.pending.length && sample.pending[0].frontier <= stats.frontierMs) {
          sample.latency.push(stats.endTime - sample.pending.shift().received)
        }
      }
    },
  })
  const input = chart.setSeries(series)
  const dispose = openFeed(series, {
    session, create: true,
    snapshot(data) {
      if (data.slots.length !== 86_400 || !input.setHistory(data)) {
        fail('Invalid 24-hour snapshot')
        return false
      }
      chart.setRange(FOCUS - 49 * MINUTE, FOCUS + MINUTE)
      return true
    },
    event(data) {
      const received = performance.now()
      if (sample?.recording) {
        sample.events++
        if (sample.live) sample.pending.push({ received, frontier: data.closedBeforeMs })
      }
      input.push(data)
    },
    disconnected: () => input.disconnected(),
  })
  return {
    ready: ready.promise,
    canvas: host.querySelector('.wc-main'),
    bounds: () => latest,
    assertHealthy() { if (error) throw error },
    begin(live) {
      sample = {
        live, recording: true, events: 0, draws: [], latency: [], pending: [],
        leftMin: Infinity, leftMax: -Infinity, spanMin: Infinity, spanMax: -Infinity,
      }
    },
    stop() { sample.recording = false },
    finish() {
      if (error) throw error
      const range = chart.getRange()
      if (range?.coverage.priced !== 50 || range.startMs !== FOCUS - 49 * MINUTE ||
        range.endMs !== FOCUS + MINUTE || range.volume.value !== 7320) {
        throw new Error('Lost the fixed replay range')
      }
      const result = { symbol, events: sample.events, drawMs: summary(sample.draws),
        width: latest.width, height: latest.height, dpr: latest.dpr, pricedMinutes: range.coverage.priced }
      if (sample.live) {
        if (!latest.following || sample.pending.length) throw new Error('Undrawn live updates')
        result.latencyMs = summary(sample.latency)
      } else {
        if (sample.leftMax <= sample.leftMin || sample.spanMax <= sample.spanMin || latest.following) {
          throw new Error('Expected pan and zoom movement on ' + symbol)
        }
        result.leftRangeMs = round(sample.leftMax - sample.leftMin)
        result.spanRangeMs = round(sample.spanMax - sample.spanMin)
      }
      sample = undefined
      return result
    },
    drawCount: () => totalDraws,
    goLive: () => chart.goLive(),
    dispose,
    async close() {
      chart.destroy()
      host.remove()
      await fetch('/control/' + session + '/end', { method: 'POST' })
    },
  }
}

// Drive the real canvas listeners, alternating a drag and anchored wheel
// zoom every two seconds. A fixed time function keeps motion independent of Hz.
function gesture(view) {
  const canvas = view.canvas
  const rect = canvas.getBoundingClientRect()
  const { plotWidth: w, plotHeight: h } = view.bounds()
  const base = { pointerId: 7, pointerType: 'mouse', button: 0, bubbles: true, cancelable: true,
    clientY: rect.top + .45 * h }
  const pointer = (name, x) => canvas.dispatchEvent(new PointerEvent(name, {
    ...base, clientX: rect.left + w * x, buttons: name === 'pointerup' ? 0 : 1,
  }))
  let dragging = false
  let previous = 0
  function release() {
    if (dragging) pointer('pointerup', .35)
    dragging = false
  }
  return {
    release,
    step(elapsed) {
      const phase = (elapsed % 4000) / 2000
      if (phase < 1) {
        if (!dragging) pointer('pointerdown', .35)
        dragging = true
        pointer('pointermove', .35 + .16 * (1 - Math.cos(phase * Math.PI * 2)))
      } else {
        release()
        const current = -90 * (1 - Math.cos(phase * Math.PI * 2))
        canvas.dispatchEvent(new WheelEvent('wheel', { ...base,
          clientX: rect.left + .56 * w, deltaY: current - previous,
        }))
        previous = current
      }
    },
  }
}

export async function prepare({ symbols, timeframeMs }) {
  const views = Array.from({ length: symbols }, (_, i) => mount('DEMO' + i, timeframeMs))
  await Promise.all(views.map(v => v.ready))
  await frame()
  return {
    async navigation(duration, warmup = false) {
      const gestures = views.map(gesture)
      const intervals = []
      if (!warmup) for (const v of views) v.begin(false)
      const start = await frame()
      let last = start
      while (last - start < duration) {
        for (const g of gestures) g.step(last - start)
        const next = await frame()
        intervals.push(next - last)
        last = next
      }
      for (const g of gestures) g.release()
      for (const v of views) v.assertHealthy()
      if (warmup) return
      return { actualMs: round(last - start), frameMs: summary(intervals), charts: views.map(v => v.finish()) }
    },
    async live(duration) {
      for (const v of views) v.goLive()
      await frame()
      await frame()
      if (views.some(v => !v.bounds().following)) throw new Error('Go live failed')
      for (const v of views) v.begin(true)
      const start = performance.now()
      await sleep(duration)
      const actualMs = round(performance.now() - start)
      for (const v of views) v.stop()
      await frame()
      await frame()
      return { actualMs, charts: views.map(v => v.finish()) }
    },
    async idle(duration) {
      for (const v of views) v.dispose()
      await sleep(300)
      const before = views.map(v => v.drawCount())
      await sleep(duration)
      return views.map((v, i) => v.drawCount() - before[i])
    },
    async close() { await Promise.all(views.map(v => v.close())) },
  }
}
