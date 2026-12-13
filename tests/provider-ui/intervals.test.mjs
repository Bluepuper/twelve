import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { startServer } from '../../server/server.mjs'
import { installFixtures } from '../acceptance/harness.mjs'
import { assertLayout, button, labelsFit } from '../acceptance/interactions.mjs'

const minute = Date.parse('2025-05-01T10:42:00Z')
const symbol = 'BTC/USD'
const providerKey = 'offline-interval-fixture'
const selectName = 'More timeframes'
const paint = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

test('switch timeframes using real chart controls on desktop and phone', { timeout: 20_000 }, async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())

  for (const width of [1366, 320]) await t.test(`${width} CSS px`, async t => {
    const subscribed = Promise.withResolvers()
    let historyFetches = 0
    let now = minute
    const server = await startServer({
      port: 0, apiKey: providerKey, now: () => now,
      fetchHistory: async () => {
        historyFetches++
        return Response.json({
          status: 'ok', meta: { symbol, interval: '1min', exchange_timezone: 'UTC' },
          values: [{ datetime: '2025-05-01 10:41:00', open: '100', high: '112', low: '99', close: '108' }],
        })
      },
      openSocket() {
        const socket = {
          close() {},
          send(data) {
            if (JSON.parse(data).action !== 'subscribe') return
            this.receive({ event: 'subscribe-status', status: 'ok', success: [{ symbol }] })
            subscribed.resolve(this)
          },
          receive(body) { this.onmessage({ data: JSON.stringify(body) }) },
          quote(second, price) { this.receive({ event: 'price', symbol, timestamp: minute / 1000 + second, price }) },
        }
        queueMicrotask(() => socket.onopen?.())
        return socket
      },
    })

    const touch = width === 320
    const page = await browser.newPage({
      viewport: { width, height: 800 }, isMobile: touch, hasTouch: touch, deviceScaleFactor: touch ? 2 : 1,
    })
    t.after(async () => {
      await page.close()
      await server.close()
    })
    page.setDefaultTimeout(4000)
    const errors = []
    const historyRequests = []
    const sockets = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', request => {
      if (request.headers()['x-chart-history'] === '1') historyRequests.push(request.url())
    })
    page.on('websocket', socket => sockets.push(socket.url()))
    await installFixtures(page)
    await page.goto(server.origin + '/demo/')
    const upstream = await subscribed.promise
    const chart = page.locator('.wc-chart')
    const selector = chart.getByRole('combobox', { name: selectName })
    const menuValue = chart.locator('.wc-timeframe-value')
    const basis = page.locator('#quote-basis')
    const notice = page.locator('#market-notice')
    const secondsCopy = 'Candles use server arrival times. Historical seconds are unavailable, and gaps may occur.'
    const waitFrame = ms => chart.and(page.locator(`[data-timeframe-ms="${ms}"]`)).waitFor()
    const chooseQuick = label => touch ? button(page, label).tap() : button(page, label).press('Enter')
    const activeQuick = () => chart.locator('[data-action=timeframe][aria-pressed=true]').allTextContents()

    await chart.locator('.wc-quality').filter({ hasText: /^History$/ }).waitFor()
    const ink = await page.evaluateHandle(async () => (await import('/tests/acceptance/fixture.js')).observeInk())
    const initialHistoryRequests = historyRequests.length
    assert.deepEqual(await activeQuick(), ['1m'])
    assert.equal(await selector.inputValue(), '60000')
    assert.equal(await menuValue.innerText(), 'More')
    assert.deepEqual(await selector.locator('optgroup').evaluateAll(groups => groups.map(group => [
      group.label, [...group.querySelectorAll('option:enabled')].map(option => option.text),
    ])), [
      ['Historical + live', ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h']],
      ['Live only', ['1s', '5s', '10s', '15s', '30s']],
    ])
    if (!touch) {
      await button(page, '15m').focus()
      await page.keyboard.press('Tab')
      assert.ok(await selector.evaluate(control => control === document.activeElement))
    }
    for (const [ms, label, shortcut] of [
      [60_000, 'More', '1m'], [180_000, '3m'], [300_000, 'More', '5m'],
      [900_000, 'More', '15m'], [1_800_000, '30m'],
    ]) {
      if (!touch && ms === 180_000) await page.keyboard.press('3')
      else await selector.selectOption(String(ms))
      await waitFrame(ms)
      assert.equal(await selector.inputValue(), String(ms))
      assert.equal(await menuValue.innerText(), label)
      assert.deepEqual(await activeQuick(), shortcut ? [shortcut] : [])
    }
    for (const ms of [1000, 5000]) {
      await selector.selectOption(String(ms))
      await waitFrame(ms)
      assert.equal(await selector.inputValue(), String(ms))
      assert.deepEqual(await activeQuick(), [])
      assert.ok(await chart.locator('.wc-reading').isHidden(), 'minute-only prices cannot populate second candles')
      assert.equal(await basis.innerText(), 'Live quotes only')
      assert.equal(await notice.innerText(), secondsCopy)
    }
    // Provider time holds at :00. Only the relay's clock advances.
    now = minute + 5300
    upstream.quote(0, 100)
    now = minute + 6100
    upstream.quote(0, 103)
    await chart.locator('.wc-time').filter({ hasText: /^10:42:05 UTC$/ }).waitFor()
    await chart.locator('.wc-reading b').nth(3).filter({ hasText: /^103\.00$/ }).waitFor()
    assert.deepEqual(await chart.locator('.wc-reading b').allTextContents(),
      ['100.00', '103.00', '100.00', '103.00', '2'])
    assert.equal(await notice.innerText(), secondsCopy)
    assert.match(await page.locator('#quote-time').innerText(), /10:42:00 UTC/)
    await selector.selectOption('1000')
    await waitFrame(1000)
    await chart.locator('.wc-time').filter({ hasText: /^10:42:06 UTC$/ }).waitFor()
    assert.equal(await chart.locator('.wc-reading b').nth(3).innerText(), '103.00')
    assert.equal(await chart.locator('.wc-reading b').last().innerText(), '1')
    const plot = await ink.evaluate(read => read().main)
    assert.ok(plot.labels.some(label => label.text === '10:42:06'))
    labelsFit(plot, (await chart.locator('.wc-main').boundingBox()).width)
    await assertLayout(page)
    const menu = await selector.boundingBox()
    assert.deepEqual(menu, await menuValue.boundingBox())
    const toolbar = await chart.locator('.wc-toolbar').boundingBox()
    assert.ok(menu.x >= toolbar.x && menu.x + menu.width <= toolbar.x + toolbar.width)
    if (touch) assert.ok(menu.height >= 40)

    now = minute + 11_400
    upstream.quote(0, 101)
    await chart.locator('.wc-time').filter({ hasText: /^10:42:11 UTC$/ }).waitFor()
    assert.equal(await chart.getAttribute('data-status'), 'loading')
    for (const [label, ms] of [['5m', 300_000], ['15m', 900_000], ['1m', 60_000]]) {
      await chooseQuick(label)
      await waitFrame(ms)
      assert.deepEqual(await activeQuick(), [label])
      assert.equal(await selector.inputValue(), String(ms))
      assert.equal(await menuValue.innerText(), 'More')
      assert.doesNotMatch(await notice.innerText(), /Historical seconds/)
    }
    await paint(page)
    assert.deepEqual(await chart.locator('.wc-reading b').allTextContents(),
      ['–', '103.00', '100.00', '101.00', '3'])
    assert.equal(await chart.locator('.wc-quality').innerText(), 'Partial start')
    assert.match(await page.locator('#quote-basis').innerText(), /unverified coverage/i)
    assert.equal(historyFetches, 1)
    assert.equal(historyRequests.length, initialHistoryRequests)
    assert.equal(sockets.length, 1)
    assert.deepEqual(errors, [])
  })
})

test('a pinned second keeps its precise timestamp across chart timeframes', { timeout: 10_000 }, async t => {
  const server = await startServer({ port: 0 })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await server.close()
  })
  const page = await browser.newPage({ viewport: { width: 320, height: 800 }, isMobile: true, hasTouch: true })
  await installFixtures(page)
  await page.goto(server.origin + '/tests/acceptance/fixture.html')
  await page.addStyleTag({ url: '/demo/demo.css' })
  await page.evaluate(async () => {
    const { init } = await import('/dist/chart.js')
    const host = document.querySelector('main')
    host.classList.add('frame')
    const chart = init(host, { timeframeMs: 1000, quoteStream: true })
    const symbol = 'BTC/USD'
    const input = chart.setSeries({ symbol, baseMs: 1000, tickSize: .01 })
    const midnight = Date.parse('2025-05-01T00:00:00Z')
    const fromMs = midnight - 10_000
    const slots = Array.from({ length: 15 }, (_, i) => ({
      startMs: fromMs + i * 1000, open: 98765.12, high: 98765.48, low: 98765.10, close: 98765.22, volume: 6,
    }))
    if (!input.setHistory({ symbol, epoch: 'session', seq: 0, fromMs, closedBeforeMs: midnight + 5000, slots })) {
      throw new Error('Second fixture rejected')
    }
    chart.inspect(midnight - 2000, 98765.45, 98765.05)
    chart.pin()
  })

  const chart = page.locator('.wc-chart[data-pinned=true][data-minute="23:59:58"]')
  const tickerTime = chart.locator('.wc-time').filter({ hasText: /^30 Apr 23:59:58 UTC$/ })
  await tickerTime.waitFor()
  await button(page, '1m').tap()
  await chart.and(page.locator('[data-timeframe-ms="60000"]')).waitFor()
  await tickerTime.waitFor()
  assert.deepEqual(await chart.locator('.wc-reading b').allTextContents(),
    ['98765.12', '98765.48', '98765.10', '98765.22', '6'])

  // Read actual text boxes to catch grid cells painting over each other.
  for (const width of [320, 360, 390, 414, 456, 480, 510, 560]) {
    await page.setViewportSize({ width, height: 800 })
    await paint(page)
    await assertLayout(page)
    const menu = await chart.getByRole('combobox', { name: selectName }).boundingBox()
    const range = await button(page, 'Range').boundingBox()
    assert.ok(menu.x + menu.width <= range.x || range.y + range.height <= menu.y,
      `timeframe menu overlaps Range at ${width} CSS px`)
    const overlaps = await chart.locator('.wc-reading').evaluate(reading => {
      const range = document.createRange()
      const text = [...reading.querySelectorAll(':scope > span:not(.wc-sr)')].map(node => {
        range.selectNodeContents(node)
        return { label: node.textContent, boxes: [...range.getClientRects()] }
      })
      return text.flatMap(({ label, boxes }, i) => text.slice(i + 1)
        .filter(other => boxes.some(a => other.boxes.some(b =>
          a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)))
        .map(other => label + ' overlaps ' + other.label))
    })
    assert.deepEqual(overlaps, [], `readout at ${width} CSS px`)
  }
})

test('a sparse four-hour inspection shows late hits as well as the first batch of gaps', async t => {
  const server = await startServer({ port: 0 })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await server.close()
  })
  const page = await browser.newPage({ viewport: { width: 320, height: 800 } })
  await installFixtures(page)
  page.setDefaultTimeout(4000)
  await page.goto(server.origin + '/tests/acceptance/fixture.html')
  await page.evaluate(async () => {
    const { init } = await import('/dist/chart.js')
    const chart = init(document.querySelector('main'), { timeframeMs: 14_400_000, quoteStream: true })
    const symbol = 'BTC/USD'
    const input = chart.setSeries({ symbol, baseMs: 1000, tickSize: .01 })
    const slots = Array.from({ length: 14_400 }, (_, i) => i % 60 ? { startMs: i * 1000, missing: true }
      : { startMs: i * 1000, open: 100, high: i === 14_280 ? 101 : 100, low: i === 14_340 ? 99 : 100,
        close: 100, volume: 1 })
    input.setHistory({ symbol, epoch: 'four-hours', seq: 0, fromMs: 0, closedBeforeMs: 14_400_000, slots })
    chart.inspect(0, 101, 99)
  })
  const events = page.locator('.wc-events')
  const gaps = events.locator('.wc-gap')
  const more = events.locator('[data-action=more-events]')
  await more.waitFor()
  assert.match(await page.locator('.wc-interval').innerText(), /^4h candle/)
  assert.match(await events.innerText(), /Upper 03:58:00[\s\S]*Lower 03:59:00/)
  assert.ok(await gaps.count() < 240)
  await more.click()
  assert.ok(await events.evaluate(list => list.contains(document.activeElement)))
  await more.click()
  assert.equal(await gaps.count(), 240)
  assert.equal(await more.count(), 0)
  await assertLayout(page)
})

test('disabled timeframe options follow the series resolution', { timeout: 10_000 }, async t => {
  const server = await startServer({ port: 0 })
  const browser = await chromium.launch()
  t.after(async () => {
    await browser.close()
    await server.close()
  })
  const page = await browser.newPage()
  await installFixtures(page)
  await page.goto(server.origin + '/tests/acceptance/fixture.html')
  const fixture = await page.evaluateHandle(async () => {
    const { init } = await import('/dist/chart.js')
    const chart = init(document.querySelector('main'), { timeframeMs: 60_000 })
    return baseMs => { chart.setSeries({ symbol: 'FIXTURE', baseMs, tickSize: .01 }) }
  })
  const selector = page.getByRole('combobox', { name: selectName })
  assert.equal(await selector.locator('optgroup').count(), 0)
  assert.equal(await selector.inputValue(), '')
  await fixture.evaluate(setBase => setBase(60_000))
  assert.deepEqual(await selector.locator('option:enabled').allTextContents(), ['3m', '30m', '1h', '2h', '4h'])
  await fixture.evaluate(setBase => setBase(1000))
  assert.equal(await selector.locator('option:enabled').count(), 10)
  await fixture.dispose()
})
