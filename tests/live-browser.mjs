// Explicitly opt in with npm run test:live-browser. Only the loopback relay
// contacts the provider. Never persist WebSocket frames or provider responses.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { readApiKey } from '../server/credentials.mjs'
import { startServer } from '../server/server.mjs'
import { assertLayout, button } from './acceptance/interactions.mjs'
import { renderedCandles } from './provider-ui/candles.mjs'

const directory = 'evidence/history'
const viewport = { width: 1366, height: 768 }
const requests = { rest: 0, sockets: 0, subscriptions: 0 }
const historyStarts = []
let stage = 'setup'

// The chart writes its readout and status in the same animation frame as
// Canvas. Record the end of that draw, independently of Playwright polling.
function markDraws() {
  const marked = new Set()
  function mark(name) {
    if (marked.has(name)) return
    performance.mark(name)
    marked.add(name)
  }
  const observer = new MutationObserver(() => {
    if (document.querySelector('#quote-time[datetime]')) mark('quote')
    const chart = document.querySelector('.wc-quotes[data-status]')
    if (chart?.querySelector('.wc-reading:not(.wc-no-reading) .wc-time:not(:empty)')) mark('candles')
    if (chart?.dataset.status === 'unverified') mark('liveClose')
    if (marked.size === 3) observer.disconnect()
  })
  observer.observe(document, { childList: true, attributes: true, subtree: true })
}

async function viewer(browser, origin, apiKey, name) {
  stage = name + ' history'
  const before = { ...requests }
  const page = await browser.newPage({ viewport })
  await page.addInitScript(markDraws)
  const stats = { bars: 0, quotes: 0, snapshots: 0, advances: 0, errors: 0, unsafe: 0 }
  const quoteMinutes = new Set()
  const partialStarts = new Set()
  const history = Promise.withResolvers()
  let frontier, published, firstHistoryAt
  page.on('console', () => stats.errors++)
  page.on('pageerror', () => stats.errors++)
  page.on('request', req => {
    if (!req.url().startsWith(origin + '/') || req.url().includes(apiKey)) stats.unsafe++
  })
  page.on('websocket', socket => {
    if (socket.url() !== origin.replace('http:', 'ws:') + '/twelve') stats.unsafe++
    socket.on('framereceived', ({ payload }) => {
      if (String(payload).includes(apiKey)) stats.unsafe++
      const { type, data, timestampMs, partialStart } = JSON.parse(payload)
      if (type === 'minutes') {
        stats.bars = data.bars.length
        firstHistoryAt ??= Date.now()
        published ??= new Set(data.bars.map(bar => bar.startMs / 60_000))
        history.resolve()
      }
      if (type === 'quote') {
        stats.quotes++
        const minute = Math.floor(timestampMs / 60_000)
        if (partialStart) partialStarts.add(minute)
        quoteMinutes.add(minute)
      }
      if (type === 'snapshot') {
        stats.snapshots++
        frontier = data.closedBeforeMs
      }
      if (type === 'event' && data.closedBeforeMs > frontier) {
        stats.advances++
        frontier = data.closedBeforeMs
      }
      if (['error', 'history-error', 'stream-down'].includes(type)) stats.errors++
    })
  })
  await page.goto(origin + '/demo/')
  const canvas = page.locator('.wc-main')
  // A forming candle can now paint before REST responds. Require both a
  // draw and an actual history frame before counting visible minute bars.
  let timeout
  try {
    await Promise.race([history.promise, new Promise((_, reject) => { timeout = setTimeout(reject, 15_000) })])
  } finally { clearTimeout(timeout) }
  await page.waitForFunction(() => performance.getEntriesByName('candles').length, null, { timeout: 15_000 })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const original = await canvas.elementHandle()
  const rect = await canvas.boundingBox()
  stats.visible = (await renderedCandles(canvas)).length
  assert.ok(stats.bars > 0 && stats.bars <= 1440 && stats.visible > 1)
  stats.requests = Object.fromEntries(Object.keys(before).map(k => [k, requests[k] - before[k]]))
  await assertLayout(page)
  // Publication checks may run during a warm join or a quiet stream.
  // Count only checks whose UTC deadlines have actually passed.
  function repairBudget(now) {
    let previous = Math.max(...published)
    const missing = new Set()
    const checkGap = end => {
      for (let t = previous + 1; t < end; t++) {
        if (!published.has(t) && !quoteMinutes.has(t)) missing.add(t)
      }
    }
    checkGap(Math.floor(firstHistoryAt / 60_000))
    for (const minute of quoteMinutes) {
      checkGap(minute)
      previous = minute
    }
    for (const minute of partialStarts) if (!published.has(minute)) missing.add(minute)
    let budget = 0
    for (const minute of missing) {
      const age = now - (minute + 1) * 60_000
      budget += [20_000, 80_000, 120_000].filter(delay => age >= delay).length
    }
    return budget
  }
  return { page, stats, repairBudget, async verify() {
    await page.waitForFunction(() => performance.getEntriesByName('liveClose').length, null, { timeout: 150_000 })
    assert.ok(await original.evaluate(el => el === document.querySelector('.wc-main')))
    assert.deepEqual(await canvas.boundingBox(), rect)
    assert.ok(stats.quotes > 0 && stats.snapshots === 1 && stats.advances > 0)
    assert.equal(stats.errors + stats.unsafe, 0)
    assert.ok((await renderedCandles(canvas)).length > 1)
    stats.ms = await page.evaluate(() => Object.fromEntries(['candles', 'quote', 'liveClose'].map(name =>
      [name, Math.round(performance.getEntriesByName(name)[0].startTime)])))
    await assertLayout(page)
  } }
}

async function run() {
  const apiKey = readApiKey()
  assert.ok(apiKey)
  await mkdir(directory, { recursive: true })
  const browser = await chromium.launch()
  const startedAt = new Date().toISOString()
  let server
  try {
    server = await startServer({ port: 0, apiKey,
      fetchHistory(url, options) {
        historyStarts.push(Date.now())
        requests.rest++
        return fetch(url, options)
      },
      openSocket(url, options) {
        requests.sockets++
        const socket = new WebSocket(url, options)
        const send = socket.send.bind(socket)
        socket.send = text => {
          if (JSON.parse(text).action === 'subscribe') requests.subscriptions++
          send(text)
        }
        return socket
      },
    })
    const cold = await viewer(browser, server.origin, apiKey, 'cold')
    const warm = await viewer(browser, server.origin, apiKey, 'warm')
    assert.ok(requests.rest >= 1 && requests.rest <= 1 + cold.repairBudget(Date.now()))
    if (requests.rest === 1) assert.equal(warm.stats.bars, cold.stats.bars)
    stage = 'live progress'
    console.log('History visible on both pages. Waiting for an advancing live update.')
    const deadline = Date.now() + 160_000
    while ((!cold.stats.advances || !warm.stats.advances) && !cold.stats.errors && !warm.stats.errors
      && Date.now() < deadline) await cold.page.waitForTimeout(250)
    assert.ok(cold.stats.advances && warm.stats.advances)
    await Promise.all([cold.verify(), warm.verify()])
    stage = 'desktop and narrow layouts'
    const page = warm.page
    for (const frame of ['5m', '15m', '1m']) {
      await button(page, frame).click()
      await page.locator('.wc-chart[data-timeframe-ms="' + parseInt(frame) * 60_000 + '"]').waitFor()
      assert.ok((await renderedCandles(page.locator('.wc-main'))).length > 1)
    }
    await page.mouse.move(0, 0)
    await page.setViewportSize({ width: 320, height: 800 })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await assertLayout(page)
    assert.equal(requests.sockets, 1)
    assert.equal(requests.subscriptions, 1)
    const possibleBatches = Math.floor((Date.now() - Date.parse(startedAt)) / 180_000)
    assert.ok(requests.rest <= 1 + cold.repairBudget(Date.now()) + possibleBatches)
    for (let i = 1; i < historyStarts.length; i++) {
      // Allow for a few ms between scheduling a request and entering fetch.
      assert.ok(historyStarts[i] - historyStarts[i - 1] >= 9_950)
      if (i >= 2) assert.ok(historyStarts[i] - historyStarts[i - 2] >= 59_950)
    }
    assert.equal(cold.stats.errors + warm.stats.errors + cold.stats.unsafe + warm.stats.unsafe, 0)
    await cold.page.screenshot({ path: directory + '/desktop.png', fullPage: true })
    await page.screenshot({ path: directory + '/narrow.png', fullPage: true })
    const report = { startedAt, finishedAt: new Date().toISOString(), chromium: browser.version(), viewport,
      cold: cold.stats, warm: warm.stats, requests }
    await writeFile(directory + '/live-browser.json', JSON.stringify(report, null, 2) + '\n')
    console.log('PASS · navigation to chart, quote and live close in ms', cold.stats.ms, warm.stats.ms, requests)
  } finally {
    await browser.close()
    await server?.close()
  }
}

run().catch(() => {
  console.error('FAIL · live browser check during ' + stage + '. Provider and browser details withheld.')
  process.exitCode = 1
})
