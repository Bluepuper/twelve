import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { installFixtures } from '../acceptance/harness.mjs'
import { startServer } from '../../server/server.mjs'
import { action, assertLayout, button, reading } from '../acceptance/interactions.mjs'
import { renderedCandles } from './candles.mjs'

const minute = Date.parse('2025-05-01T10:42:00Z')
const key = 'mock-feature-provider-credential'
const paint = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
const history = [
  ['10:41', 108, 109, 106, 107], // Outside the selected range.
  ['10:40', 110, 112, 107, 108],
  ['10:39', 100, 111, 98, 110],
].map(([time, open, high, low, close]) => ({
  datetime: '2025-05-01 ' + time + ':00',
  open: String(open), high: String(high), low: String(low), close: String(close),
}))

test('measure and inspect closed BTC/USD history while the provider has sent no quotes', { timeout: 20_000 }, async t => {
  const upstream = Promise.withResolvers()
  let providerSocket
  let historyRequests = 0
  const server = await startServer({
    port: 0, apiKey: key, now: () => minute,
    fetchHistory: async () => {
      historyRequests++
      return Response.json({
        status: 'ok', meta: { symbol: 'BTC/USD', interval: '1min', exchange_timezone: 'UTC' }, values: history,
      })
    },
    openSocket() {
      const socket = {
        closed: false,
        close() { this.closed = true },
        send(data) {
          if (JSON.parse(data).action !== 'subscribe') return
          this.onmessage({ data: JSON.stringify({ event: 'subscribe-status', status: 'ok', success: [{ symbol: 'BTC/USD' }] }) })
          upstream.resolve(this)
        },
      }
      providerSocket = socket
      queueMicrotask(() => socket.onopen?.())
      return socket
    },
  })
  const browser = await chromium.launch()
  const sockets = []
  const unsafe = []
  const errors = []
  t.after(async () => {
    await browser.close()
    await server.close()
    assert.ok(providerSocket?.closed)
    assert.equal(sockets.length, 1)
    assert.deepEqual(unsafe, [])
    assert.deepEqual(errors, [])
  })
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } })
  page.setDefaultTimeout(4000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => {
    const address = request.url()
    if (!address.startsWith(server.origin + '/') || address.includes(key)) unsafe.push('request')
  })
  const frames = []
  page.on('websocket', socket => {
    sockets.push(socket)
    const address = socket.url()
    if (!address.startsWith(server.origin.replace('http:', 'ws:') + '/') || address.includes(key)) unsafe.push('WebSocket')
    socket.on('framereceived', ({ payload }) => {
      const text = String(payload)
      if (text.includes(key)) unsafe.push('frame')
      frames.push(JSON.parse(text).type)
    })
  })
  await page.goto(server.origin + '/demo/')
  await upstream.promise
  await page.getByText('Awaiting a price', { exact: true }).waitFor()
  await page.locator('.wc-quality').filter({ hasText: /^History$/ }).waitFor()
  const canvas = page.locator('.wc-main')
  await paint(page)
  const [left, middle, right] = await renderedCandles(canvas)
  assert.ok(left.x < middle.x && middle.x < right.x)
  const bounds = await canvas.boundingBox()
  const select = x => canvas.click({ position: { x, y: bounds.height / 2 } })
  // Candle centers provide an independent projection of the UTC boundary positions.
  await button(page, 'Range').click()
  await select(left.x - (middle.x - left.x) / 2)
  await select((middle.x + right.x) / 2)
  const range = page.locator('.wc-range-summary')
  await page.locator('[data-action=range-details]').click()
  const summary = await range.innerText()
  assert.match(summary, /10:39.*10:41/s)
  assert.match(summary, /\+?8\.00%/)
  assert.match(summary, /[−-]1\.82%/)
  assert.match(summary, /2\s*(?:\/|of)\s*2 minutes with prices/)
  assert.match(summary, /112\.00/)
  assert.match(summary, /98\.00/)
  assert.equal(await range.locator('.wc-range-volume').innerText(), 'Quotes unavailable')
  assert.doesNotMatch(summary, /\btrade volume\b/i)

  await select(middle.x)
  await page.locator('.wc-time').filter({ hasText: /^10:40 UTC$/ }).waitFor()
  assert.equal(await page.locator('.wc-time').innerText(), '10:40 UTC')
  assert.deepEqual(await reading(page), ['110.00', '112.00', '107.00', '108.00', '–'])
  const inspector = page.locator('.wc-candle-info')
  assert.match(await inspector.innerText(), /10:40.*10:41/s)
  assert.match(await inspector.innerText(), /closed/i)
  assert.match(await inspector.innerText(), /history/i)
  assert.match(await inspector.innerText(), /no second-level evidence/i)
  assert.match(await range.innerText(), /\+?8\.00%/)
  await assertLayout(page)
  await page.getByText('Awaiting a price', { exact: true }).waitFor()
  assert.deepEqual(frames.filter(type => ['minutes', 'quote', 'snapshot', 'event'].includes(type)), ['minutes'])
  assert.equal(historyRequests, 1)
})

test('published history and pinned quote corrections retain separate provenance', { timeout: 20_000 }, async t => {
  const server = await startServer({ port: 0 })
  t.after(() => server.close())
  const browser = await chromium.launch()
  t.after(() => browser.close())

  for (const width of [1366, 320]) await t.test(width + ' CSS px', async t => {
    const touch = width === 320
    const page = await browser.newPage({
      viewport: { width, height: touch ? 800 : 768 }, isMobile: touch, hasTouch: touch, deviceScaleFactor: touch ? 2 : 1,
    })
    let driver
    t.after(async () => {
      await driver?.evaluate(api => api.destroy())
      await page.close()
    })
    page.setDefaultTimeout(4000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const activate = locator => touch ? locator.tap() : locator.click()
    await installFixtures(page)
    await page.goto(server.origin + '/tests/acceptance/fixture.html')
    // Exercise the public chart input directly to supply a precise partial
    // quote minute and both revisions without a provider or browser globals.
    driver = await page.evaluateHandle(async () => {
      const { init } = await import('/dist/chart.js')
      const symbol = 'BTC/USD'
      const chart = init(document.querySelector('main'), { timeframeMs: 60_000, quoteStream: true })
      const series = { symbol, baseMs: 1000, tickSize: 0.01 }
      const flat = startMs => ({ startMs, open: 100, high: 100, low: 100, close: 100, volume: 1 })
      const slots = Array.from({ length: 60 }, (_, i) => i === 59 ? { startMs: 59_000, missing: true }
        : { ...flat(i * 1000), high: i === 12 ? 102 : 100, low: i === 36 ? 98 : 100 })
      const cursor = { symbol, epoch: 'session', closedBeforeMs: 60_000 }
      let input = chart.setSeries(series)
      if (!input.setHistory({ ...cursor, seq: 0, fromMs: 0, slots })) throw new Error('Quote fixture rejected')
      chart.setRange(0, 60_000)
      chart.inspect(0, 101, 99)
      return {
        range: () => chart.getRange(),
        history: (bar, stale) => input.setMinutes({ symbol, stale, bars: [{ startMs: 0, ...bar }] }),
        stream: () => input.push({ ...cursor, seq: 1, slot: { ...slots[6], low: 98 } }),
        recover() {
          input = chart.setSeries(series)
          return input.setHistory({ ...cursor, seq: 2, fromMs: 0, slots: slots.with(6, { ...slots[6], low: 99.5 }) })
        },
        complete() {
          input.push({ ...cursor, seq: 3, slot: flat(59_000) })
          input.push({ ...cursor, seq: 4, slot: { ...slots[6], low: 98.5 } })
        },
        destroy: () => chart.destroy(),
      }
    })
    const info = page.locator('.wc-candle-info')
    const quality = page.locator('.wc-quality')
    const display = page.locator('.wc-latest-display')
    const observations = page.locator('.wc-latest-observation')
    const order = async (first, time) => {
      const phrase = first === 'upper' ? 'Upper seen first' : 'Lower seen first'
      await page.locator('.wc-answer[data-first="' + first + '"]').waitFor()
      assert.equal(await page.locator('.wc-answer').innerText(), phrase)
      assert.equal(await page.locator('.wc-first-time').innerText(), time + ' UTC')
    }

    await order('upper', '00:00:12')
    await activate(button(page, 'Pin'))
    await page.locator('.wc-chart[data-pinned=true]').waitFor()
    assert.deepEqual(await reading(page), ['100.00', '102.00', '98.00', '100.00', '59'])
    assert.ok(await driver.evaluate(api => api.history({ open: 109, high: 124, low: 91, close: 119 }, false)))
    assert.ok(await driver.evaluate(api => api.history({ open: 110, high: 125, low: 90, close: 120 }, true)))
    await paint(page)
    const range = await driver.evaluate(api => api.range())
    assert.deepEqual([range.open, range.high.price, range.low.price, range.close], [110, 125, 90, 120])
    assert.deepEqual([range.coverage.expected, range.coverage.priced, range.stale, range.volume.unit, range.volume.value],
      [1, 1, true, 'quotes', null])
    await order('upper', '00:00:12')
    assert.equal(await quality.innerText(), 'Pinned quotes')
    const published = await info.innerText()
    assert.match(published, /Published OHLC/)
    assert.match(published, /O 110\.00\s+H 125\.00\s+L 90\.00\s+C 120\.00/)
    assert.deepEqual(await reading(page), ['100.00', '102.00', '98.00', '100.00', '59'])
    assert.match(await info.innerText(), /Stale history/)
    assert.match(await info.innerText(), /Order uses pinned quotes/)
    assert.doesNotMatch(await info.innerText(), /No second-level evidence/)
    const historyRefresh = await display.innerText()
    assert.match(historyRefresh, /History refresh.*Close 119\.00 → 120\.00/s)
    await activate(action(page, 'range-details'))
    assert.equal(await page.locator('.wc-range-volume').innerText(), 'Quotes unavailable')
    assert.match(await page.locator('.wc-range-notes').innerText(), /Stale history/)

    await driver.evaluate(api => api.stream())
    await order('lower', '00:00:06')
    assert.match(await observations.innerText(), /Pinned quotes.*00:00:06 UTC.*Low 100\.00 → 98\.00.*Received via stream/s)
    assert.equal(await display.innerText(), historyRefresh)
    assert.deepEqual(await driver.evaluate(api => api.range()), range)
    await activate(button(page, 'As seen'))
    await order('upper', '00:00:12')
    await activate(button(page, 'Now'))
    await order('lower', '00:00:06')

    assert.ok(await driver.evaluate(api => api.recover()))
    await order('upper', '00:00:12')
    assert.match(await observations.innerText(), /Pinned quotes.*00:00:06 UTC.*Low 98\.00 → 99\.50.*First seen during recovery/s)
    assert.equal(await display.innerText(), historyRefresh)
    assert.deepEqual(await driver.evaluate(api => api.range()), range)
    assert.match(await info.innerText(), /Stale history/)
    await assertLayout(page)

    // Full quote coverage replaces the overlapping published minute. Keep
    // one provenance row when the display and pinned observation agree.
    await driver.evaluate(api => api.complete())
    await order('lower', '00:00:06')
    assert.ok(await observations.isHidden())
    assert.match(await display.innerText(), /Low 99\.50 → 98\.50.*Received via stream/s)
    assert.doesNotMatch(await info.innerText(), /Stale history|Published OHLC/)
    assert.deepEqual(errors, [])
  })
})
