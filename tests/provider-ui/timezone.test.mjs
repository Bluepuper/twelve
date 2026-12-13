import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { startServer } from '../../server/server.mjs'
import { installFixtures } from '../acceptance/harness.mjs'
import { assertLayout, button, reading } from '../acceptance/interactions.mjs'
import { renderedCandles } from './candles.mjs'

const fromMs = Date.parse('2025-05-01T18:12:00Z')
const closedBeforeMs = fromMs + 240_000
const timestampMs = closedBeforeMs + 12_000
const symbol = 'BTC/USD'
const slots = Array.from({ length: 240 }, (_, second) => {
  const startMs = fromMs + second * 1000
  if (second === 130) return { startMs, missing: true }
  const minute = Math.floor(second / 60)
  const open = 100 + minute * 2
  const close = open + (minute % 2 ? -1 : 1)
  const price = [open, open + 2, open - 2][second % 60] ?? close
  return {
    startMs, open: price, high: price, low: price, close: price, volume: 1,
  }
})
const snapshot = { type: 'snapshot', data: { symbol, epoch: 'utc-test', seq: slots.length, fromMs, closedBeforeMs, slots } }
const quote = { type: 'quote', price: 107, timestampMs }

test('time zone changes display labels and remembers the choice on desktop and phone', { timeout: 20_000 }, async t => {
  const server = await startServer({ port: 0 })
  t.after(() => server.close())
  const browser = await chromium.launch()
  t.after(() => browser.close())
  for (const width of [1366, 320]) await t.test(`${width} CSS px`, async t => {
    const touch = width === 320
    const page = await browser.newPage({
      viewport: { width, height: 800 }, isMobile: touch, hasTouch: touch,
      deviceScaleFactor: touch ? 2 : 1, timezoneId: 'America/New_York',
    })
    t.after(() => page.close())
    page.setDefaultTimeout(4000)
    // The quote is from May. Local should use the device's current winter offset.
    await page.clock.setFixedTime(new Date('2025-12-01T00:00:00Z'))
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    let connections = 0
    await installFixtures(page)
    await page.route('**/config', route => route.fulfill({ json: { twelveData: true } }))
    await page.routeWebSocket('**/twelve', socket => {
      connections++
      socket.send(JSON.stringify(snapshot))
      socket.send(JSON.stringify(quote))
    })
    await page.goto(server.origin + '/demo/')

    const picker = page.getByRole('combobox', { name: 'Chart time zone' })
    const quoteTime = page.locator('#quote-time')
    const waitQuote = text => quoteTime.and(page.getByText(text, { exact: true })).waitFor()
    const chart = page.locator('.wc-chart')
    const canvas = page.locator('.wc-main')
    const candleTime = page.locator('.wc-time')
    const rangeTime = page.locator('.wc-range-time')
    const activate = (locator, options) => touch ? locator.tap(options) : locator.click(options)
    await waitQuote('2025-05-01 · 18:16:12 UTC')
    await candleTime.filter({ hasText: /18:1[56] UTC$/ }).waitFor()
    assert.equal(await picker.inputValue(), '0')
    assert.equal(await picker.locator('[value=local]').innerText(), 'Local (UTC-05:00)')
    assert.equal(await page.locator('#quote-price').innerText(), '$107.00')
    const utcStamp = await quoteTime.getAttribute('datetime')
    assert.equal(utcStamp, '2025-05-01T18:16:12.000Z')

    const ink = await page.evaluateHandle(async () => (await import('/tests/acceptance/fixture.js')).observeInk())
    const box = await canvas.boundingBox()
    const pick = x => activate(canvas, { position: { x, y: box.height / 2 } })
    const candles = await renderedCandles(canvas)
    assert.ok(candles.length >= 4)
    const [first, second, third, fourth] = candles.slice(0, 4).map(candle => candle.x)
    await activate(button(page, 'Range'))
    await pick((first + second) / 2)
    await pick((third + fourth) / 2)
    await rangeTime.filter({ hasText: /18:13.*18:15/ }).waitFor()
    const rangeBounds = () => chart.evaluate(node => [node.dataset.rangeStartMs, node.dataset.rangeEndMs].map(Number))
    const utcRange = [fromMs + 60_000, fromMs + 180_000]
    assert.deepEqual(await rangeBounds(), utcRange)
    const measuredReturn = await page.locator('.wc-return').innerText()
    await pick(third)
    await activate(button(page, 'Pin'))
    const pinned = page.locator('.wc-chart[data-pinned=true][data-minute="18:14"]')
    await pinned.waitFor()
    const values = await reading(page)
    assert.deepEqual(values, ['104.00', '106.00', '102.00', '105.00', '59'])
    await activate(button(page, 'Gap 18:14:10'))
    const focused = page.locator('.wc-focus span')
    await focused.filter({ hasText: /^Focused on 18:14:10 UTC$/ }).waitFor()

    await picker.selectOption('345')
    await waitQuote('2025-05-02 · 00:01:12 UTC+05:45')
    await candleTime.filter({ hasText: /^1 May 23:59 UTC\+05:45$/ }).waitFor()
    await button(page, 'Gap 23:59:10').waitFor()
    await focused.filter({ hasText: /^Focused on 23:59:10 UTC\+05:45$/ }).waitFor()
    await rangeTime.filter({ hasText: /2025-05-01 23:58.*2025-05-02 00:00/ }).waitFor()
    assert.equal(await quoteTime.getAttribute('datetime'), utcStamp)
    assert.equal(await page.locator('#quote-price').innerText(), '$107.00')
    assert.deepEqual(await rangeBounds(), utcRange)
    assert.equal(await page.locator('.wc-return').innerText(), measuredReturn)
    assert.ok(await pinned.isVisible())
    assert.deepEqual(await reading(page), values)
    assert.deepEqual(await renderedCandles(canvas), candles)
    const plot = await ink.evaluate(read => read().main)
    const selectedLabel = plot.labels.find(label => label.text === '23:59')
    assert.ok(selectedLabel, 'pinned time is painted in the chosen zone')
    assert.equal(connections, 1)

    await assertLayout(page)
    const menu = await picker.boundingBox()
    const plotBox = await canvas.boundingBox()
    assert.ok(menu.x > plotBox.x + plotBox.width / 2 && menu.x + menu.width <= plotBox.x + plotBox.width + 1)
    assert.ok(menu.y > plotBox.y + plotBox.height / 2 && menu.y + menu.height <= plotBox.y + plotBox.height + 1)
    assert.ok(selectedLabel.right + plotBox.x <= menu.x + 1, 'the picker leaves room for the pinned time label')
    await page.reload()
    await waitQuote('2025-05-02 · 00:01:12 UTC+05:45')
    assert.equal(await picker.inputValue(), '345')
    await picker.selectOption('local')
    await waitQuote('2025-05-01 · 13:16:12 UTC-05:00')
    await picker.selectOption('-210')
    await waitQuote('2025-05-01 · 14:46:12 UTC-03:30')
    assert.equal(connections, 2)
    assert.deepEqual(errors, [])
  })
})

test('each range caption follows its own chart across display midnight', { timeout: 10_000 }, async t => {
  const server = await startServer({ port: 0 })
  t.after(() => server.close())
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await installFixtures(page)
  await page.goto(server.origin + '/tests/acceptance/fixture.html')
  const midnight = fromMs + 180_000 // 18:15 UTC is midnight at +05:45.
  const driver = await page.evaluateHandle(async ({ snapshot: initial, next }) => {
    const { init } = await import('/dist/chart.js')
    const { symbol, epoch, fromMs, closedBeforeMs, seq } = initial
    const frontiers = []
    const charts = Array.from({ length: 2 }, (_, index) => {
      const host = document.querySelector('main').appendChild(document.createElement('div'))
      const chart = init(host, {
        timeframeMs: 60_000, utcOffsetMinutes: 345,
        onDraw({ frontierMs }) { frontiers[index] = frontierMs },
      })
      const input = chart.setSeries({ symbol, baseMs: 1000, tickSize: 0.01 })
      if (!input.setHistory(initial)) throw new Error('Midnight fixture rejected')
      chart.setRange(fromMs, fromMs + 60_000)
      return { chart, input }
    })
    return async () => {
      charts[0].input.push({ symbol, epoch, seq: seq + 1, closedBeforeMs: closedBeforeMs + 1000, slot: next })
      charts[1].chart.resize()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return frontiers
    }
  }, {
    snapshot: { ...snapshot.data, closedBeforeMs: midnight, seq: 180, slots: slots.slice(0, 180) },
    next: slots[180],
  })
  const captions = page.locator('.wc-range-time')
  const before = '23:57–23:58 UTC+05:45'
  await captions.nth(1).filter({ hasText: '23:57' }).waitFor()
  // The frontier excludes midnight until that second closes on the first chart.
  assert.deepEqual(await captions.allTextContents(), [before, before])
  assert.deepEqual(await driver.evaluate(advance => advance()), [midnight + 1000, midnight])
  assert.deepEqual(await captions.allTextContents(), ['1 May ' + before, before])
})
