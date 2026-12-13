import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { chromium } from 'playwright'
import { assertLayout, button } from '../acceptance/interactions.mjs'
import { renderedCandles, renderedCoverage } from '../provider-ui/candles.mjs'
import { assertChartUnmoved, inspectEmptyChart } from '../provider-ui/startup.mjs'

const { outputDirectory, headers } = JSON.parse(await readFile('vercel.json', 'utf8'))
const siteHeaders = Object.fromEntries(headers[0].headers.map(({ key, value }) => [key, value]))
const assets = new Set(await readdir(outputDirectory, { recursive: true }))
const origin = 'https://twelve-sable.vercel.app'
const endpoint = '/api/twelve'
const minute = Date.parse('2025-05-01T10:42:00Z')
const symbol = 'BTC/USD'
const secondsCopy = 'Candles use server arrival times. Historical seconds are unavailable, and gaps may occur.'
const published = [94_100, 94_200, 94_050].map((open, index) => ({
  startMs: minute - (3 - index) * 60_000,
  open,
  high: open + 120,
  low: open - 120,
  close: open + (index === 1 ? -80 : 80),
}))
const observed = [
  { startMs: minute, open: 94_121.25, high: 94_123.45, low: 94_121.25, close: 94_123.45, volume: 2 },
]
const snapshot = {
  type: 'snapshot',
  data: { symbol, encoding: 'sparse-v1', epoch: 'relay', seq: 1, fromMs: minute,
    closedBeforeMs: minute + 1000, missingCount: 0, observed },
}

async function hosted(t, options, config) {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage(options)
  page.setDefaultTimeout(4000)
  const errors = []
  const sockets = []
  let socketRead = 0
  let waiting
  let checks = 0
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  // Serve the actual build with its deployment headers. Only the configuration
  // response and same-origin WebSocket are supplied by the test.
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const file = url.pathname.slice(1) || 'index.html'
    if (url.origin === origin && request.method() === 'GET' && !url.search) {
      if (url.pathname === endpoint) {
        checks++
        return route.fulfill({
          contentType: 'application/json',
          headers: { 'Cache-Control': 'no-store' },
          ...await config(),
        })
      }
      if (assets.has(file)) return route.fulfill({ path: outputDirectory + '/' + file, headers: siteHeaders })
    }
    errors.push(request.url())
    return route.abort()
  })
  await page.routeWebSocket('**/*', socket => {
    if (socket.url() !== 'wss://' + new URL(origin).host + endpoint) {
      errors.push(socket.url())
      return socket.close()
    }
    socket.onMessage(() => errors.push('Unexpected outbound WebSocket message'))
    sockets.push(message => socket.send(JSON.stringify(message)))
    waiting?.()
  })
  return {
    page, errors, sockets,
    checks: () => checks,
    async nextSocket() {
      if (socketRead === sockets.length) await new Promise(resolve => { waiting = resolve })
      waiting = undefined
      return sockets[socketRead++]
    },
    click(name) { return options.hasTouch ? button(page, name).tap() : button(page, name).click() },
  }
}

async function assertNoFallback(page) {
  const body = page.locator('body')
  assert.doesNotMatch(await body.textContent(), /synthetic|replay|setup:key|terminal|credential/i)
  assert.equal(await body.locator('#setup, #twelve, #replay, #scenario, #reset, form, a[href]').count(), 0)
}

test('only live site assets are published', async () => {
  for (const name of ['index.html', 'hosted.js', 'quotes.js', 'quote-price.js', 'dist/chart.js']) {
    assert(assets.has(name), name)
  }
  for (const name of ['fixtures', 'server', 'tests', 'main.js', 'host.js', 'hosted.html']) {
    assert(!assets.has(name), name)
  }
  for (const name of assets) {
    if (!/\.(?:js|css|html)$/.test(name)) continue
    const contents = await readFile(outputDirectory + '/' + name, 'utf8')
    assert.doesNotMatch(contents, /synthetic replay|replayConnection|createReplay|\/control\/|\/feed\/|quote-strip|quote-count|Arrivals in this tab/i, name)
  }
})

for (const [device, options] of Object.entries({
  desktop: { viewport: { width: 1280, height: 900 } },
  phone: { viewport: { width: 320, height: 800 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
})) {
  test('the hosted chart paints before configuration and keeps its place on ' + device, { timeout: 20_000 }, async t => {
    const config = Promise.withResolvers()
    const site = await hosted(t, options, () => config.promise)
    const { page } = site
    await page.goto(origin)

    const canvas = page.locator('canvas.wc-main')
    let loading
    try {
      loading = await inspectEmptyChart(page)
      await page.getByRole('heading', { level: 1, name: 'Candle Explorer', exact: true }).waitFor()
      assert.equal(await page.title(), 'Candle Explorer · BTC/USD · Twelve Data')
      assert.doesNotMatch(await page.locator('.wc-prompt').innerText(), /compare (?:price |provider )?levels/i)
      assert.equal(site.checks(), 1)
      assert.deepEqual(site.sockets, [])
      const intervals = page.getByRole('combobox', { name: 'More timeframes' })
      const notice = page.locator('#market-notice')
      await intervals.selectOption('1000')
      await notice.filter({ hasText: secondsCopy + ' Checking live BTC/USD availability.' }).waitFor()
      assert.equal(await page.locator('#quote-basis').innerText(), 'Live quotes only')
      assert.equal(await page.locator('#connection').innerText(), 'Connecting')
      await assertLayout(page)
      await intervals.selectOption('60000')
      await notice.filter({ hasText: /^Checking live BTC\/USD availability\.$/ }).waitFor()
    } finally {
      config.resolve({ json: { twelveData: true } })
    }

    const send = await site.nextSocket()
    await assertChartUnmoved(page, loading)
    assert.deepEqual(await renderedCandles(canvas), [])
    send({ type: 'minutes', data: { symbol, stale: false, bars: published } })
    await page.locator('.wc-quality').filter({ hasText: /^History$/ }).waitFor()
    assert.deepEqual((await renderedCandles(canvas)).map(candle => candle.color), ['up', 'down', 'up'])
    await assertChartUnmoved(page, loading)
    assert.equal(site.checks(), 1)
    assert.deepEqual(site.errors, [])
  })

  test('a closed candle with one provider timestamp starts with a compact summary on ' + device,
    { timeout: 15_000 }, async t => {
      const site = await hosted(t, options, () => ({ json: { twelveData: true } }))
      const { page, click } = site
      await page.goto(origin)
      const send = await site.nextSocket()
      send({ ...snapshot, data: { ...snapshot.data, closedBeforeMs: minute + 60_000, missingCount: 59 } })
      await page.locator('.wc-quality').filter({ hasText: /^Sparse quotes$/ }).waitFor()
      const canvas = page.locator('.wc-main')
      const [candle] = await renderedCandles(canvas)
      const position = { x: candle.x, y: (await canvas.boundingBox()).height / 2 }
      await (options.hasTouch ? canvas.tap({ position }) : canvas.click({ position }))

      const inspector = page.getByRole('region', { name: 'Candle inspector' })
      await inspector.getByText('All 2 quotes share one timestamp, 10:42:00 UTC.', { exact: true }).waitFor()
      assert.equal(await inspector.locator('.wc-recording-coverage').innerText(), '1 of 60 seconds with quotes')
      assert.equal(await inspector.locator('.wc-recording-prices').innerText(), '2 quotes · High 94123.45 · Low 94121.25')
      assert.equal(await inspector.locator('.wc-results, .wc-question, .wc-hit, [data-level]').count(), 0)
      const strip = inspector.locator('.wc-strip')
      assert.equal(await strip.isVisible(), false)
      const gap = 'Gap 10:42:01–10:42:59'
      await click(gap)
      await strip.waitFor()
      assert.equal(await button(page, gap).getAttribute('aria-pressed'), 'true')
      await click('Close detail')
      await strip.waitFor({ state: 'hidden' })
      assert.equal(await button(page, gap).getAttribute('aria-pressed'), 'false')
      await click('Pin')
      await page.locator('.wc-chart[data-pinned=true]').waitFor()
      await button(page, 'As seen').waitFor()
      await assertLayout(page)
      assert.deepEqual(site.errors, [])
    })

  test('live configuration, quotes and history on ' + device, { timeout: 20_000 }, async t => {
    let configured = false
    const site = await hosted(t, options, () => ({ json: { twelveData: configured } }))
    const { page, click } = site
    const status = text => page.locator('#connection').filter({ hasText: text }).waitFor()
    const notice = text => page.locator('#market-notice').filter({ hasText: text }).waitFor()
    const quote = text => page.locator('#quote-price').filter({ hasText: text }).waitFor()
    const canvas = page.locator('.wc-main')
    await page.addInitScript(() => {
      const baseline = new Set(Object.getOwnPropertyNames(window))
      window.addedGlobals = () => Object.getOwnPropertyNames(window).filter(name =>
        !baseline.has(name) && name !== 'addedGlobals' && !name.startsWith('__playwright') &&
        !(window[name] instanceof Element))
    })
    await page.goto(origin)
    await status(/^Unavailable$/)
    await notice(/Live BTC\/USD quotes from Twelve Data are currently unavailable/)
    await assertNoFallback(page)
    await assertLayout(page)
    assert.deepEqual(site.sockets, [])
    assert.equal(await page.locator('.wc-chart').count(), 0)
    await quote(/^—$/)

    configured = true
    await click('Retry')
    const send = await site.nextSocket()
    assert.equal(site.checks(), 2)
    send({ type: 'minutes', data: { symbol, stale: false, bars: published } })
    await notice(/Showing closed minutes/)
    await page.locator('.wc-quality').filter({ hasText: /^History$/ }).waitFor()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.ok((await renderedCandles(canvas)).length >= published.length)
    await quote(/^—$/)
    const waitingTop = (await canvas.boundingBox()).y
    send({ type: 'quote', price: 94_121.25, timestampMs: minute })
    await quote('$94,121.25')
    await status(/^Receiving$/)
    assert.equal(await page.locator('#quote-time').getAttribute('datetime'), '2025-05-01T10:42:00.000Z')
    send({ type: 'quote', price: 94_123.45, timestampMs: minute + 1000 })
    send(snapshot)
    await quote('$94,123.45')
    await status(/^Streaming$/)
    assert.equal(await page.locator('#quote-time').getAttribute('datetime'), '2025-05-01T10:42:01.000Z')
    assert.equal(await page.locator('#quote-count, #quote-strip').count(), 0)
    assert.equal(await page.getByText('Arrivals in this tab', { exact: true }).count(), 0)
    await page.evaluate(() => new Promise(resolve => {
      window.addEventListener('hashchange', resolve, { once: true })
      location.hash = '#replay'
    }))
    await quote('$94,123.45')
    await status(/^Streaming$/)
    await assertNoFallback(page)
    assert.equal(site.checks(), 2)
    assert.equal(site.sockets.length, 1)
    assert.deepEqual(await page.evaluate(() => window.addedGlobals()), [])
    assert.doesNotMatch(await page.locator('.wc-primary').innerHTML(),
      /startMs|closedBeforeMs|["']slots["']|api[_-]?key|password|bearer\s/i)
    assert.equal((await canvas.boundingBox()).y, waitingTop, 'The first quotes should not shift the chart')
    await assertLayout(page)

    send({ type: 'history-error', code: 'rate-limit' })
    await notice(/^Stale history\./)
    await status(/^Streaming$/)
    await click('Disconnect')
    await status(/^Offline$/)
    await quote('$94,123.45')
    await assertLayout(page)
    await click('Reconnect')
    const reconnect = await site.nextSocket()
    reconnect({ type: 'error', code: 'subscription' })
    await status(/^Stopped$/)
    await notice(/BTC\/USD streaming is unavailable/)
    await assertNoFallback(page)
    await quote('$94,123.45')

    await click('Retry')
    const recovery = await site.nextSocket()
    recovery({ ...snapshot, data: { ...snapshot.data, fromMs: minute + 1000, closedBeforeMs: minute + 2000,
      observed: [{ ...observed[0], startMs: minute + 1000 }] } })
    await notice(/History rejected/)
    await quote('$94,123.45')
    await assertLayout(page)
    await click('Start fresh')
    await notice(/Waiting for the first BTC\/USD quote from Twelve Data/)
    assert.equal(site.checks(), 3)
    await quote(/^—$/)
    await page.locator('.wc-main.wc-waiting').waitFor()
    await assertNoFallback(page)
    assert.deepEqual(site.errors, [])
  })
}

test('a published close before the range can change a breakout without changing the measured move', { timeout: 15_000 }, async t => {
  const site = await hosted(t, {}, () => ({ json: { twelveData: true } }))
  const { page } = site
  await page.goto(origin)
  const send = await site.nextSocket()
  const history = bars => send({ type: 'minutes', data: { symbol, stale: false, bars } })
  history(published)
  await page.locator('.wc-quality').filter({ hasText: /^History$/ }).waitFor()
  await site.click('Range')
  const canvas = page.locator('.wc-main')
  for (const key of ['End', 'Enter', 'ArrowLeft', 'Enter']) await canvas.press(key)
  await page.locator('.wc-range-time').filter({ hasText: '10:41–10:42 UTC' }).waitFor()
  const endpoints = page.locator('.wc-endpoints')
  const move = await endpoints.innerText()
  await page.locator('[data-action=breakout]').click()
  const level = page.getByLabel('Breakout level', { exact: true })
  await level.fill('94125')
  await level.press('Enter')
  await page.locator('.wc-breakout-reading').filter({ hasText: /pending/i }).waitFor()
  assert.equal(await page.locator('.wc-confirmed').innerText(), '1')

  // The prior close moves from below to exactly on the line. A cached
  // result keyed only by the range summary would still report an approach.
  history(published.with(1, { ...published[1], close: 94_125 }))
  await page.locator('.wc-approaches').filter({ hasText: /^0$/ }).waitFor()
  assert.equal(await endpoints.innerText(), move)
  assert.equal(site.sockets.length, 1)
  assert.deepEqual(site.errors, [])
})

test('provider seconds show the pending quote before a snapshot and reuse the connection', { timeout: 15_000 }, async t => {
  const site = await hosted(t, {}, () => ({ json: { twelveData: true } }))
  const { page } = site
  await page.goto(origin)
  const send = await site.nextSocket()
  send({ type: 'minutes', data: { symbol, stale: false, bars: published } })
  const canvas = page.locator('.wc-main')
  const notice = page.locator('#market-notice')
  await notice.filter({ hasText: /Showing closed minutes/ }).waitFor()
  const intervals = page.getByRole('combobox', { name: 'More timeframes' })
  await intervals.selectOption('1000')
  await notice.filter({ hasText: secondsCopy }).waitFor()
  await page.locator('.wc-main.wc-waiting').waitFor()
  assert.deepEqual(await renderedCandles(canvas), [])

  send({ type: 'quote', price: 94_121.25, timestampMs: minute })
  await notice.filter({ hasText: /later provider timestamp/ }).waitFor()
  assert.match(await notice.innerText(), /^Candles use provider timestamps\. Historical seconds are unavailable/)
  await page.locator('.wc-quality').filter({ hasText: /^Forming$/ }).waitFor()
  assert.equal((await renderedCandles(canvas)).length, 1)
  assert.deepEqual(await page.locator('.wc-reading b').allTextContents(),
    ['94121.25', '94121.25', '94121.25', '94121.25', '1'])
  send(snapshot)
  await page.locator('.wc-chart[data-status=unverified]').waitFor()
  await page.locator('.wc-time').filter({ hasText: '10:42:00 UTC' }).waitFor()
  assert.equal((await renderedCandles(canvas)).length, 1)
  assert.deepEqual(await page.locator('.wc-reading b').allTextContents(),
    ['94121.25', '94123.45', '94121.25', '94123.45', '2'])
  await intervals.selectOption('5000')
  await page.locator('.wc-quality').filter({ hasText: 'Forming' }).waitFor()
  await site.click('1m')
  await page.locator('.wc-chart[data-timeframe-ms="60000"]').waitFor()
  assert.equal((await renderedCandles(canvas)).length, published.length + 1)
  assert.doesNotMatch(await notice.innerText(), /Historical seconds/)
  await intervals.selectOption('5000')
  await site.click('Disconnect')
  await notice.filter({ hasText: /Historical seconds are unavailable.*Disconnected\. Reconnect/ }).waitFor()
  assert.equal(await page.locator('#quote-basis').innerText(), 'Live quotes only')
  assert.equal(site.sockets.length, 1)
  assert.equal(site.checks(), 1)
  assert.deepEqual(site.errors, [])
})

for (const width of [1280, 320]) {
  test('the seconds chart separates actual arrivals from a shared provider timestamp at ' + width + 'px',
    { timeout: 15_000 }, async t => {
      const phone = width === 320
      const site = await hosted(t, {
        viewport: { width, height: 840 }, hasTouch: phone, isMobile: phone, deviceScaleFactor: phone ? 2 : 1,
      }, () => ({ json: { twelveData: true } }))
      const { page } = site
      await page.goto(origin)
      const send = await site.nextSocket()
      const canvas = page.locator('.wc-main')
      const intervals = page.getByRole('combobox', { name: 'More timeframes' })
      const time = page.locator('.wc-time')
      const values = page.locator('.wc-reading b')
      const quote = (ms, price, extra) => send({
        type: 'quote', price, timestampMs: minute, receivedMs: minute + ms, ...extra,
      })
      const pending = { startMs: minute, open: 94_120, high: 94_126, low: 94_117, close: 94_121, volume: 9 }
      // A warm join supplies the provider OHLC, but only the latest receipt is known.
      quote(10_200, 94_121, { pending })
      await page.locator('.wc-quality').filter({ hasText: /^Forming$/ }).waitFor()
      assert.deepEqual(await values.allTextContents(), ['94120.00', '94126.00', '94117.00', '94121.00', '9'])
      send({ type: 'minutes', data: { symbol, stale: false, bars: published } })
      await intervals.selectOption('1000')
      await time.filter({ hasText: /^10:42:10 UTC$/ }).waitFor()
      assert.deepEqual(await values.allTextContents(), ['94121.00', '94121.00', '94121.00', '94121.00', '1'])
      assert.equal((await renderedCandles(canvas)).length, 1)
      assert.equal(await page.locator('#quote-basis').innerText(), 'Live quotes only')
      assert.equal(await page.locator('#market-notice').innerText(), secondsCopy)
      quote(10_800, 94_123)
      quote(11_025, 94_122)
      quote(13_125, 94_124)
      await time.filter({ hasText: /^10:42:13 UTC$/ }).waitFor()
      assert.equal(await page.locator('#quote-time').getAttribute('datetime'), new Date(minute).toISOString())
      assert.equal(await page.locator('#connection').innerText(), 'Receiving')
      const candles = await renderedCandles(canvas)
      assert.equal(candles.length, 3)
      const [first, second, third] = candles.map(candle => candle.x)
      assert.ok(Math.abs(third - second - 2 * (second - first)) < 2)
      assert.deepEqual(await renderedCoverage(canvas, [(second + third) / 2]), [{ hatch: true, marker: 'red' }])
      const position = { x: first, y: (await canvas.boundingBox()).height / 2 }
      await (phone ? canvas.tap({ position }) : canvas.click({ position }))
      await time.filter({ hasText: /^10:42:10 UTC$/ }).waitFor()
      assert.deepEqual(await values.allTextContents(), ['94121.00', '94123.00', '94121.00', '94123.00', '2'])
      assert.equal(await button(page, 'Pin').isVisible(), false)
      await assertLayout(page)
      await intervals.selectOption('5000')
      await page.locator('.wc-chart[data-timeframe-ms="5000"]').waitFor()
      assert.deepEqual(await values.allTextContents(), ['94121.00', '94124.00', '94121.00', '94124.00', '4'])

      // Published prices reconcile in provider time without fabricating arrivals.
      await site.click('1m')
      await page.locator('.wc-chart[data-timeframe-ms="60000"]').waitFor()
      assert.deepEqual(await values.allTextContents(), ['94120.00', '94126.00', '94117.00', '94124.00', '12'])
      const before = await renderedCandles(canvas)
      assert.equal(before.length, published.length + 1)
      quote(60_600, 94_127, { timestampMs: minute + 60_000 })
      send({ ...snapshot, data: { ...snapshot.data, closedBeforeMs: minute + 60_000, missingCount: 59,
        observed: [{ ...pending, close: 94_124, volume: 12 }] } })
      await page.locator('.wc-chart[data-status=unverified]').waitFor()
      assert.deepEqual(await values.allTextContents(), ['94127.00', '94127.00', '94127.00', '94127.00', '1'])
      // Following moves the viewport forward by one candle. The closed
      // provider slot replaces its preview once and the new minute forms.
      const after = await renderedCandles(canvas)
      assert.deepEqual(after.map(candle => candle.color), ['down', 'up', 'up', 'up'])
      assert.deepEqual(after.map(candle => candle.x), before.map(candle => candle.x))
      const closed = { position: { ...position, x: after.at(-2).x } }
      await (phone ? canvas.tap(closed) : canvas.click(closed))
      await time.filter({ hasText: /^10:42 UTC$/ }).waitFor()
      assert.deepEqual(await values.allTextContents(), ['94120.00', '94126.00', '94117.00', '94124.00', '12'])
      await page.locator('.wc-quality').filter({ hasText: /^Sparse quotes$/ }).waitFor()
      await assertLayout(page)
      assert.equal(site.sockets.length, 1)
      assert.equal(site.checks(), 1)
      assert.deepEqual(site.errors, [])
    })
}

test('a failed retry before the first snapshot restores both the header and arrival candle', { timeout: 15_000 }, async t => {
  const site = await hosted(t, { reducedMotion: 'reduce' }, () => ({ json: { twelveData: true } }))
  const { page } = site
  await page.goto(origin)
  const first = await site.nextSocket()
  first({ type: 'quote', timestampMs: minute, receivedMs: minute + 1200, price: 94_123.45 })
  await page.getByRole('combobox', { name: 'More timeframes' }).selectOption('1000')
  const close = page.locator('.wc-reading b').nth(3)
  await close.filter({ hasText: '94123.45' }).waitFor()
  await site.click('Disconnect')
  await site.click('Reconnect')
  const second = await site.nextSocket()
  second({ type: 'quote', timestampMs: minute + 60_000, receivedMs: minute + 61_100, price: 99_500 })
  await close.filter({ hasText: '99500.00' }).waitFor()
  await site.click('Disconnect')
  await close.filter({ hasText: '94123.45' }).waitFor()
  assert.equal(await page.locator('#quote-price').innerText(), '$94,123.45')
  assert.equal(await page.locator('#quote-time').getAttribute('datetime'), new Date(minute).toISOString())
  assert.deepEqual(site.errors, [])
})

test('a rejected reconnect restores the last quote and permits a valid earlier retry', { timeout: 15_000 }, async t => {
  const site = await hosted(t, { reducedMotion: 'reduce' }, () => ({ json: { twelveData: true } }))
  const { page } = site
  const quote = (seconds, price) => ({
    type: 'quote', timestampMs: minute + seconds * 1000, receivedMs: minute + seconds * 1000 + 500, price,
  })
  await page.goto(origin)
  const first = await site.nextSocket()
  first(quote(1, 94_123.45))
  first(snapshot)
  const streaming = page.locator('.wc-chart[data-status=unverified]')
  await streaming.waitFor()
  await site.click('Disconnect')
  await site.click('Reconnect')
  const second = await site.nextSocket()
  second(quote(120, 99_500))
  await page.locator('#quote-price').filter({ hasText: '$99,500.00' }).waitFor()
  second({ ...snapshot, data: { ...snapshot.data, epoch: 'short', fromMs: minute + 119_000,
    closedBeforeMs: minute + 120_000, observed: [{ ...observed[0], startMs: minute + 119_000 }] } })
  await page.locator('#market-notice').filter({ hasText: /History rejected/ }).waitFor()
  assert.equal(await page.locator('#quote-price').innerText(), '$94,123.45')
  assert.equal(await page.locator('#quote-time').getAttribute('datetime'), new Date(minute + 1000).toISOString())
  const third = await site.nextSocket()
  third({ ...quote(1, 94_123.45), cached: true })
  third(snapshot)
  await streaming.waitFor()
  third({ ...quote(1, 94_125), receivedMs: minute + 1780 })
  await page.locator('#quote-price').filter({ hasText: '$94,125.00' }).waitFor()
  await page.locator('.wc-reading b').nth(3).filter({ hasText: '94125.00' }).waitFor()
  await page.getByRole('combobox', { name: 'More timeframes' }).selectOption('1000')
  await page.locator('.wc-time').filter({ hasText: /^10:42:01 UTC$/ }).waitFor()
  assert.deepEqual(await page.locator('.wc-reading b').allTextContents(),
    ['94123.45', '94125.00', '94123.45', '94125.00', '2'])
  assert.deepEqual(site.errors, [])
})

test('older candles use the hosted endpoint without reopening the feed', { timeout: 15_000 }, async t => {
  const site = await hosted(t, {}, () => ({ json: { twelveData: true } }))
  const { page } = site
  const before = published[0].startMs
  const bars = Array.from({ length: 30 }, (_, i) => ({
    startMs: before - (30 - i) * 60_000, open: 93_500, high: 93_540, low: 93_490, close: 93_530,
  }))
  const requests = []
  await page.route(origin + endpoint + '?before=' + before, route => {
    requests.push(route.request().headers()['x-chart-history'])
    return route.fulfill({ json: { symbol, bars } })
  })
  await page.goto(origin)
  const send = await site.nextSocket()
  send({ type: 'minutes', data: { symbol, stale: false, bars: published } })
  const canvas = page.locator('.wc-main')
  const open = page.locator('.wc-reading b').first()
  await open.getByText('94050.00', { exact: true }).waitFor()
  assert.deepEqual(requests, [])
  const loaded = page.waitForResponse(origin + endpoint + '?before=' + before)
  await canvas.hover()
  await page.mouse.wheel(-700, 0)
  await (await loaded).finished()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await canvas.press('PageUp')
  await canvas.press('PageUp')
  await open.getByText('93500.00', { exact: true }).waitFor()
  await canvas.press('End')
  await open.getByText('94050.00', { exact: true }).waitFor()
  assert.deepEqual(requests, ['1'])
  assert.equal(site.checks(), 1)
  assert.equal(site.sockets.length, 1)
  assert.deepEqual(site.errors, [])
})

test('malformed configuration and a service failure keep the chart empty', { timeout: 15_000 }, async t => {
  const responses = [{ json: { twelveData: 'true' } }, { status: 503, body: 'Unavailable' }]
  const site = await hosted(t, {}, () => responses.shift())
  const { page, click } = site
  const status = page.locator('#connection').filter({ hasText: /^Unavailable$/ })
  await page.goto(origin)
  await status.waitFor()
  await click('Retry')
  await status.waitFor()
  assert.equal(site.checks(), 2)
  assert.equal(await page.locator('.wc-chart').count(), 0)
  assert.deepEqual(site.sockets, [])
  assert.equal(site.errors.length, 1)
  assert.match(site.errors[0], /503/)
  await assertNoFallback(page)
})
