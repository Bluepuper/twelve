import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { startServer } from '../../server/server.mjs'
import { assertLayout, button, reading } from '../acceptance/interactions.mjs'
import { renderedCandles } from './candles.mjs'

const minute = 60_000
const day = 1440 * minute
const now = Date.parse('2025-05-03T00:15:00Z')
const symbol = 'BTC/USD'
const timeframe = 15 * minute
const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const paint = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
const openAt = time => 90_000 + (time - now) / minute * 3
const providerResponse = values => Response.json({
  status: 'ok', meta: { symbol, interval: '1min', exchange_timezone: 'UTC' }, values,
})

function providerPage(before) {
  const values = Array.from({ length: 1440 }, (_, index) => {
    const time = before - (index + 1) * minute
    const open = openAt(time)
    return {
      datetime: new Date(time).toISOString().slice(0, 19).replace('T', ' '),
      open, high: open + 10, low: open - 4, close: open + 6,
    }
  })
  return providerResponse(values)
}

const isHistory = request => new URL(request.url()).pathname === '/twelve' && request.headers()['x-chart-history'] === '1'
const loaderSelector = '.wc-primary .history-loader'

function waitForLoaderToClear(page) {
  return page.waitForFunction(selector => {
    const loader = document.querySelector(selector)
    return !loader || (!loader.classList.contains('is-loading') && getComputedStyle(loader).opacity === '0')
  }, loaderSelector)
}

async function setup(t, phone = false) {
  const upstream = []
  const pending = []
  const server = await startServer({
    port: 0, apiKey: 'offline-history-fixture', now: () => now,
    fetchHistory(url, { signal }) {
      upstream.push(new URL(url))
      if (upstream.length === 1) return providerPage(now)
      const page = Promise.withResolvers()
      pending.push({ ...page, signal })
      return page.promise
    },
    openSocket() {
      const socket = {
        close() {},
        send(message) {
          if (JSON.parse(message).action !== 'subscribe') return
          queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({
            event: 'subscribe-status', status: 'ok', success: [{ symbol }],
          }) }))
        },
      }
      queueMicrotask(() => socket.onopen?.())
      return socket
    },
  })
  let browser
  const errors = []
  t.after(async () => {
    await browser?.close()
    await server.close()
    assert.deepEqual(errors, [])
  })
  browser = await chromium.launch()
  const page = await browser.newPage(phone
    ? { viewport: { width: 320, height: 800 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }
    : { viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(4000)
  page.on('pageerror', error => errors.push(error.message))
  const requests = []
  page.on('request', request => { if (isHistory(request)) requests.push(new URL(request.url())) })
  await page.goto(server.origin + '/demo/')
  await page.locator('.wc-quality').filter({ hasText: /^History$/ }).waitFor()
  const canvas = page.locator('.wc-main')
  const chart = page.locator('.wc-chart')
  const activate = name => phone ? button(page, name).tap() : button(page, name).click()
  const session = phone ? await page.context().newCDPSession(page) : undefined

  async function drag() {
    await canvas.scrollIntoViewIfNeeded()
    const bounds = await canvas.boundingBox()
    const y = Math.round(bounds.y + bounds.height / 3)
    const from = Math.round(bounds.x + bounds.width * .08)
    const to = Math.round(bounds.x + bounds.width * .55)
    if (session) {
      const touch = (type, x) => session.send('Input.dispatchTouchEvent', { type,
        touchPoints: x === undefined ? [] : [{ x, y, id: 1 }] })
      await touch('touchStart', from)
      await touch('touchMove', to)
      await touch('touchEnd')
    } else {
      await page.mouse.move(from, y)
      await page.mouse.down()
      await page.mouse.move(to, y, { steps: 3 })
      await page.mouse.up()
      await page.mouse.move(1, 1)
    }
    await paint(page)
  }

  async function pageUp(count) {
    await canvas.focus()
    for (let index = 0; index < count; index++) await page.keyboard.press('PageUp')
    await paint(page)
  }

  async function approachEdge(before, steps) {
    const index = requests.length
    await pageUp(steps)
    assert.equal(requests.length, index, 'panning near the current day should not eagerly fetch the next page')
    await Promise.all([
      page.waitForRequest(isHistory),
      (async () => {
        for (let swipe = 0; swipe < 6; swipe++) await drag()
      })(),
    ])
    assert.deepEqual(requests.slice(index).map(url => url.searchParams.get('before')), [String(before)])
    const deadline = Date.now() + 2000
    while (pending.length <= index && Date.now() < deadline) await delay(10)
    assert.equal(pending.length, index + 1, 'one page went through the real loopback relay')
    const activeLoader = `${loaderSelector}.is-loading[data-edge="left"][aria-hidden="true"]`
    await page.waitForFunction(selector => {
      const loader = document.querySelector(selector)
      return loader && Number(getComputedStyle(loader).opacity) > 0
    }, activeLoader)
    assert.ok(await page.locator(activeLoader).evaluate(el => {
      const overlay = el.getBoundingClientRect()
      const canvas = el.closest('.wc-primary').querySelector('.wc-main')
      const plot = canvas.getBoundingClientRect()
      const x = overlay.left + 20
      const y = overlay.top + overlay.height / 2
      return Math.abs(overlay.left - plot.left) < 1 && Math.abs(overlay.top - plot.top) < 1 &&
        overlay.bottom < plot.bottom && document.elementFromPoint(x, y) === canvas
    }), 'the left-edge loader lets input reach the plot underneath')
    return pending[index]
  }

  async function assertSeam(before) {
    const seen = new Map()
    const bounds = await canvas.boundingBox()
    for (const { x: offset } of await renderedCandles(canvas)) {
      const x = bounds.x + offset
      const y = bounds.y + bounds.height / 3
      if (phone) await page.touchscreen.tap(x, y)
      else await page.mouse.move(x, y)
      await paint(page)
      const values = await reading(page)
      seen.set(values[0], { values, time: await page.locator('.wc-time').textContent() })
    }
    for (const start of [before - 2 * timeframe, before - timeframe, before]) {
      const open = openAt(start)
      const last = openAt(start + timeframe - minute)
      const expected = [open, last + 10, open - 4, last + 6].map(value => value.toFixed(2))
      const actual = seen.get(expected[0])
      const time = new Date(start).toISOString()
      assert.ok(actual, 'visible candle missing for ' + time)
      assert.deepEqual(actual.values, [...expected, '–'])
      assert.equal(actual.time, date.format(start) + ' ' + time.slice(11, 16) + ' UTC')
    }
  }

  async function respond(pending, payload) {
    const arrived = page.waitForResponse(res => isHistory(res.request()))
    pending.resolve(payload)
    const res = await arrived
    assert.equal(res.status(), 200)
    assert.equal(await res.finished(), null)
    await paint(page)
    return res.json()
  }

  async function apply(pending, before) {
    const plotted = await renderedCandles(canvas)
    assert.ok(plotted.length >= 4)
    await respond(pending, providerPage(before))
    assert.equal(await chart.getAttribute('data-following'), 'false')
    assert.equal(await chart.getAttribute('data-timeframe-ms'), String(timeframe))
    assert.deepEqual(await renderedCandles(canvas), plotted, 'loading older candles shifted the current viewport')
    await waitForLoaderToClear(page)
    await drag()
    await assertSeam(before)
  }

  await activate('15m')
  await chart.and(page.locator('[data-timeframe-ms="900000"]')).waitFor()
  assert.deepEqual(requests, [])
  assert.equal(upstream.length, 1)
  return { page, canvas, chart, requests, upstream, activate, pageUp, approachEdge, respond, apply }
}

test('desktop pans through two older days and stops fetching after an empty page', { timeout: 25_000 }, async t => {
  const { page, canvas, requests, upstream, pageUp, approachEdge, respond, apply } = await setup(t)
  for (const [index, steps] of [[1, 20], [2, 19]]) {
    const before = now - index * day
    await apply(await approachEdge(before, steps), before)
  }
  const pending = await approachEdge(now - 3 * day, 19)
  const oldestView = await renderedCandles(canvas)
  assert.deepEqual(await respond(pending, providerResponse([])), { symbol, bars: [] })
  await waitForLoaderToClear(page)
  await pageUp(3)
  assert.deepEqual(await renderedCandles(canvas), oldestView)
  assert.equal(requests.length, 3)
  assert.equal(upstream.length, 4)
  await assertLayout(page)
})

test('phone swipes into older history and leaving the page cancels a pending request', { timeout: 25_000 }, async t => {
  const { page, chart, requests, upstream, approachEdge, apply } = await setup(t, true)
  const first = now - day
  await apply(await approachEdge(first, 20), first)
  await assertLayout(page)

  const second = now - 2 * day
  const pending = await approachEdge(second, 19)
  assert.equal(await chart.getAttribute('data-following'), 'false')
  assert.equal(await chart.getAttribute('data-timeframe-ms'), String(timeframe))
  await page.goto('about:blank')
  const deadline = Date.now() + 2000
  while (!pending.signal.aborted && Date.now() < deadline) await delay(10)
  assert.ok(pending.signal.aborted, 'the abandoned provider page should be canceled')
  pending.resolve(providerPage(second))
  assert.equal(requests.length, 2)
  assert.equal(upstream.length, 3)
})
