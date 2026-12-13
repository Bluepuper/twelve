// Offline Chromium measurement. A second viewer repeatedly reconnects to
// a shared, warm relay after a day with just one observed second per minute.
import assert from 'node:assert/strict'
import { cpus } from 'node:os'
import { chromium } from 'playwright'
import { startServer } from '../../server/server.mjs'

const end = Date.UTC(2026, 9, 4, 13, 15)
const symbol = 'BTC/USD'
let requests = 0, subscriptions = 0
const server = await startServer({
  port: 0, apiKey: 'offline-fixture', now: () => end,
  async fetchHistory() {
    requests++
    const values = Array.from({ length: 1440 }, (_, i) => ({
      datetime: new Date(end - (i + 1) * 60_000).toISOString().slice(0, 19).replace('T', ' '),
      open: 96100, high: 96120, low: 96090, close: 96103.57,
    }))
    return Response.json({ status: 'ok', meta: { symbol, interval: '1min' }, values })
  },
  openSocket() {
    const socket = {
      close() {},
      send(text) {
        if (JSON.parse(text).action !== 'subscribe') return
        subscriptions++
        const emit = message => this.onmessage({ data: JSON.stringify(message) })
        emit({ event: 'subscribe-status', status: 'ok', success: [{ symbol }] })
        for (let timestamp = end / 1000 - 86_400; timestamp <= end / 1000; timestamp += 60) {
          emit({ event: 'price', symbol, timestamp, price: 96103.57 })
        }
      },
    }
    queueMicrotask(() => socket.onopen?.())
    return socket
  },
})

let browser
try {
  browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } })
  // Navigate to the real loopback document so the browser can open native
  // local sockets. This probe owns both clients and the chart mount.
  await page.route('**/demo/main.js', route => route.fulfill({ contentType: 'text/javascript', body: '' }))
  await page.goto(server.origin + '/demo/')
  const results = await page.evaluate(async end => {
    const { init } = await import('/dist/chart.js')
    const { openQuotes, QUOTES } = await import('/demo/reference-feed.js')
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Reconnect benchmark timed out')), 20_000)
    })
    const anchor = new WebSocket('/twelve')
    const seeded = new Promise((resolve, reject) => {
      let minutes = false, live = false
      anchor.onerror = anchor.onclose = () => reject(new Error('Unable to seed relay'))
      anchor.onmessage = ({ data }) => {
        const message = JSON.parse(data)
        if (message.type === 'minutes') minutes = true
        if (message.type === 'event' && message.data.closedBeforeMs === end) live = true
        if (minutes && live) resolve()
      }
    })
    await Promise.race([seeded, timeout])
    let drawn
    const host = document.getElementById('chart')
    // This harness bypasses the demo bootstrap, which normally removes the loading preview.
    host.replaceChildren()
    const chart = init(host, { timeframeMs: 60_000, quoteStream: true, onDraw: stats => drawn?.(stats) })
    const samples = []
    let bytes
    for (let i = 0; i < 35; i++) {
      const input = chart.setSeries(QUOTES)
      const ready = Promise.withResolvers()
      let received, size, minutes
      const start = performance.now()
      const dispose = openQuotes(QUOTES, {
        socket(url) {
          const socket = new WebSocket(url)
          socket.addEventListener('message', ({ data }) => {
            received = performance.now()
            size = data.length // All fields in this fixture are ASCII.
          })
          return socket
        },
        minutes(data) {
          // Pin the sparse live candle before published history covers it on
          // the first warmup. All measured reconnects apply history on arrival.
          if (data.bars.length === 1440 && (i === 0 || input.setMinutes(data))) minutes = data
        },
        snapshot(data) {
          const parsed = performance.now()
          if (!minutes || data.slots.length !== 86_400 || !input.setHistory(data)) {
            ready.reject(new Error('Incomplete recovery'))
            return false
          }
          const accepted = performance.now()
          bytes = size
          drawn = stats => {
            if (stats.frontierMs !== end || !stats.visibleCount || !stats.following) {
              return ready.reject(new Error('Expected a live chart'))
            }
            ready.resolve({ decode: parsed - received, apply: accepted - parsed,
              draw: stats.endTime - stats.startTime, reconnectToDraw: stats.endTime - start })
          }
        },
        disconnected() { ready.reject(new Error('Unexpected disconnect')) },
      })
      const sample = await Promise.race([ready.promise, timeout])
      drawn = undefined
      dispose()
      if (chart.inspect(end - 60_000, 97000, 95000).reason !== 'missing-coverage') {
        throw new Error('Lost gap information')
      }
      if (i === 0) {
        chart.pin()
        if (!input.setMinutes(minutes)) throw new Error('Rejected initial history')
      } else if (host.querySelector('.wc-chart').dataset.pinned !== 'true') throw new Error('Lost pin')
      if (i >= 5) samples.push(sample)
    }
    chart.destroy()
    anchor.close()
    return { samples, bytes }
  }, end)
  assert.equal(requests, 1)
  assert.equal(subscriptions, 1)
  const { samples, bytes } = results
  const timingsMs = {}
  for (const metric of Object.keys(samples[0])) {
    const sorted = samples.map(s => s[metric]).sort((a, b) => a - b)
    const at = p => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(2)
    timingsMs[metric] = { median: at(.5), p95: at(.95) }
  }
  console.log(JSON.stringify({ cpu: cpus()[0].model, node: process.version, chromium: browser.version(),
    samples: samples.length, requests, subscriptions, snapshotBytes: bytes, timingsMs }, null, 2))
} finally {
  await browser?.close()
  await server.close()
}
