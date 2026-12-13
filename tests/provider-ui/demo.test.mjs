import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { startServer } from '../../server/server.mjs'
import { assertLayout, button, reading } from '../acceptance/interactions.mjs'
import { renderedCandles, renderedCoverage } from './candles.mjs'
import { assertChartUnmoved, inspectEmptyChart } from './startup.mjs'

const key = 'provider-ui-injected-value'
const minute = Date.parse('2025-05-01T10:42:00Z') / 1000
const minuteMs = 60_000
const historyTime = minute * 1000
const timeout = 20_000
const narrow = { viewport: { width: 320, height: 800 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }

async function until(predicate) {
  const end = Date.now() + 4000
  while (!predicate() && Date.now() < end) await delay(10)
  assert.ok(predicate())
}

// Full browser → loopback WebSocket → real relay. Only the upstream socket
// and history transport are replaced. Never read local credentials or contact a provider.
async function setup(t, { configured = true, phone = false, path = '/demo/', clock = false,
  fetchHistory = async () => new Response(null, { status: 503 }), now = () => historyTime,
  historyTimeoutMs, historyIdleMs, beforeOpen } = {}) {
  const subscriptions = []
  const historyRequests = []
  const server = await startServer({
    port: 0, apiKey: configured ? key : undefined, now, historyTimeoutMs, historyIdleMs,
    fetchHistory(url, options) {
      historyRequests.push(new URL(url))
      return fetchHistory(url, options)
    },
    openSocket() {
      const socket = {
        closed: false,
        close() { this.closed = true },
        send(data) {
          if (JSON.parse(data).action === 'subscribe') subscriptions.push(socket)
        },
        emit(value) { this.onmessage({ data: JSON.stringify(value) }) },
        accept() { this.emit({ event: 'subscribe-status', status: 'ok', success: [{ symbol: 'BTC/USD' }] }) },
        quote(second, price) { this.emit({ event: 'price', timestamp: minute + second, symbol: 'BTC/USD', price }) },
      }
      queueMicrotask(() => socket.onopen?.())
      return socket
    },
  })
  const browser = await chromium.launch()
  const errors = []
  const connections = []
  const frameTypes = []
  t.after(async () => {
    await browser.close()
    await server.close()
    assert.deepEqual(errors, [])
    assert.ok(subscriptions.every(socket => socket.closed))
  })
  async function open(pathname) {
    const page = await browser.newPage(phone ? narrow : { viewport: { width: 1280, height: 900 } })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => errors.push(message.text()))
    page.on('request', request => {
      if (!request.url().startsWith(server.origin + '/') || request.url().includes(key)) errors.push('Unsafe request')
    })
    page.on('websocket', socket => {
      connections.push(socket.url())
      const upstream = new URL(socket.url()).pathname === '/twelve'
      if (!socket.url().startsWith(server.origin.replace('http:', 'ws:') + '/') || socket.url().includes(key)) {
        errors.push('Unsafe socket')
      }
      socket.on('framereceived', ({ payload }) => {
        if (String(payload).includes(key)) errors.push('Credential in frame')
        if (upstream) frameTypes.push(JSON.parse(payload).type)
      })
    })
    if (clock) await page.clock.install()
    await beforeOpen?.(page)
    await page.goto(server.origin + pathname)
    return page
  }
  const page = await open(path)
  return {
    page, open, subscriptions, connections, historyRequests, frameTypes,
    async next(index = 0) {
      await until(() => subscriptions.length > index)
      return subscriptions[index]
    },
  }
}

const paint = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
const historyBar = (offset, open, high, low, close) => ({
  datetime: new Date(historyTime + offset * minuteMs).toISOString().slice(0, 19).replace('T', ' '),
  open: String(open), high: String(high), low: String(low), close: String(close),
})
const historyResponse = values => Response.json({
  status: 'ok', meta: { symbol: 'BTC/USD', interval: '1min', exchange_timezone: 'UTC' }, values,
})

for (const phone of [false, true]) {
  test('the local chart paints before configuration and keeps its place on ' + (phone ? 'phone' : 'desktop'),
    { timeout }, async t => {
      const config = Promise.withResolvers()
      const history = Promise.withResolvers()
      let checks = 0
      const { page, next, subscriptions, connections, historyRequests } = await setup(t, {
        phone,
        fetchHistory: () => history.promise,
        beforeOpen: page => page.route('**/config', async route => {
          checks++
          await config.promise
          await route.continue()
        }),
      })
      const canvas = page.locator('canvas.wc-main')
      let loading
      try {
        await until(() => checks === 1)
        loading = await inspectEmptyChart(page)
        await page.getByRole('heading', { level: 1, name: 'Candle Explorer', exact: true }).waitFor()
        assert.equal(await page.title(), 'Candle Explorer · BTC/USD · Twelve Data')
        assert.doesNotMatch(await page.locator('.wc-prompt').innerText(), /compare (?:price |provider )?levels/i)
        assert.deepEqual(connections, [])
        assert.deepEqual(subscriptions, [])
        assert.deepEqual(historyRequests, [])
      } finally {
        config.resolve()
      }

      await next()
      await assertChartUnmoved(page, loading)
      assert.deepEqual(await renderedCandles(canvas), [])
      history.resolve(historyResponse([historyBar(-1, 100000, 100007, 99998, 100005)]))
      await page.locator('.wc-quality').filter({ hasText: /^History$/ }).waitFor()
      assert.deepEqual((await renderedCandles(canvas)).map(candle => candle.color), ['up'])
      await assertChartUnmoved(page, loading)
      assert.equal(checks, 1)
    })
}

test('closed REST candles paint before any quote and stay interactive until provider time advances', { timeout }, async t => {
  const { page, next, historyRequests, connections, frameTypes } = await setup(t, {
    clock: true,
    fetchHistory: async () => historyResponse([
      historyBar(-1, 100006, 100010, 100003, 100004),
      historyBar(-2, 100000, 100007, 99998, 100005),
    ]),
  })
  const upstream = await next()
  const canvas = page.locator('.wc-main')
  await page.getByText('History', { exact: true }).waitFor({ timeout: 2000 })
  await paint(page)
  const candles = await renderedCandles(canvas)
  assert.deepEqual(candles.map(candle => candle.color), ['up', 'down'])
  assert.equal(historyRequests.length, 1)
  await page.getByText('Awaiting a price', { exact: true }).waitFor()
  const chart = await page.locator('.wc-chart').elementHandle()
  const box = await canvas.boundingBox()
  await page.mouse.move(box.x + candles[0].x, box.y + box.height / 2)
  await paint(page)
  assert.deepEqual((await reading(page)).slice(0, 4), ['100000.00', '100007.00', '99998.00', '100005.00'])
  assert.equal(await page.locator('.wc-time').innerText(), '10:40 UTC')
  assert.match(await page.locator('.wc-price').textContent(), /^Pointer \d/)

  upstream.accept()
  upstream.quote(5, 100000)
  await page.getByText('$100,000.00', { exact: true }).waitFor()
  for (let second = 1; second <= 61; second++) {
    await page.clock.runFor(1000)
    upstream.quote(5, 100000 + second / 100)
  }
  await page.getByText('$100,000.61', { exact: true }).waitFor()
  assert.match(await page.locator('#quote-time').innerText(), /10:42:05 UTC/)
  assert.deepEqual(await renderedCandles(canvas), candles)
  assert.equal(await page.locator('.wc-quality').innerText(), 'History')
  assert.equal(await page.locator('.wc-chart').getAttribute('data-pinned'), 'false')
  assert.equal(frameTypes.filter(type => type === 'quote').length, 62)
  assert.ok(!frameTypes.some(type => ['snapshot', 'event', 'heartbeat'].includes(type)))

  await page.mouse.move(0, 0)
  upstream.quote(66, 100002)
  await page.locator('.wc-chart[data-status=unverified]').waitFor()
  assert.deepEqual(await reading(page), ['100000.00', '100000.61', '100000.00', '100000.61', '62'])
  assert.equal(await page.locator('.wc-quality').innerText(), 'Sparse quotes')
  assert.deepEqual(await canvas.boundingBox(), box)
  assert.equal(connections.length, 1)
  assert.ok(await chart.evaluate(node => node.isSameNode(document.querySelector('.wc-chart'))))
  assert.equal((await renderedCandles(canvas)).length, 3)
  assert.equal(frameTypes.filter(type => type === 'snapshot').length, 1)
})

test('historical prices support touch, keyboard navigation and timeframe changes on a narrow screen', { timeout }, async t => {
  const values = Array.from({ length: 90 }, (_, i) => i + 1).filter(i => i !== 2 && i !== 5)
    .map(i => historyBar(-i, 100000 - i, 100002 - i, 99999 - i, 100000.5 - i))
  const { page, next, historyRequests, frameTypes } = await setup(t, {
    phone: true,
    fetchHistory: async url => historyResponse(new URL(url).searchParams.has('end_date') ? [] : values),
  })
  const upstream = await next()
  const canvas = page.locator('.wc-main')
  const quality = page.locator('.wc-quality')
  await quality.filter({ hasText: /^History$/ }).waitFor()
  await assertLayout(page)
  const initial = await renderedCandles(canvas)
  assert.ok(initial.length >= 6 && initial.length < values.length)
  for (const [frame, bar] of [
    ['5m', ['99999.00', '100001.00', '99998.00', '99999.50', '–']],
    ['15m', ['99988.00', '100001.00', '99987.00', '99999.50', '–']],
  ]) {
    await button(page, frame).tap()
    await paint(page)
    assert.equal(await quality.innerText(), 'History')
    assert.deepEqual(await reading(page), bar)
    await assertLayout(page)
    if (frame === '5m') {
      const [incomplete, newest] = (await renderedCandles(canvas)).slice(-2)
      assert.deepEqual(await renderedCoverage(canvas, [incomplete.x]), [{ hatch: false, marker: 'amber' }])
      const bounds = await canvas.boundingBox()
      await page.touchscreen.tap(bounds.x + newest.x, bounds.y + bounds.height / 2)
      const spoken = page.locator('.wc-primary [role=status]')
      await canvas.press('ArrowLeft')
      await spoken.filter({ hasText: /10:35 UTC, History, Incomplete .*No second-level evidence/ }).waitFor({ state: 'attached' })
      await canvas.press('ArrowRight')
      await spoken.filter({ hasText: /10:40 UTC, History, Forming .*No second-level evidence/ }).waitFor({ state: 'attached' })
    }
  }
  await button(page, '1m').tap()
  await paint(page)
  await canvas.scrollIntoViewIfNeeded()
  const current = await renderedCandles(canvas)
  const box = await canvas.boundingBox()
  await page.touchscreen.tap(box.x + current.at(-1).x, box.y + box.height / 2)
  await page.getByText(/no second-level evidence/i).first().waitFor()
  assert.equal(await button(page, 'Pin').isVisible(), false)
  assert.deepEqual(await reading(page), ['99999.00', '100001.00', '99998.00', '99999.50', '–'])
  await canvas.press('ArrowLeft')
  await paint(page)
  assert.equal(await page.locator('.wc-time').innerText(), '10:40 UTC')
  assert.deepEqual(await reading(page), ['–', '–', '–', '–', '–'])
  await canvas.press('ArrowLeft')
  await canvas.press('Enter')
  await paint(page)
  assert.equal(await page.locator('.wc-time').innerText(), '10:39 UTC')
  assert.equal(await button(page, 'Pin').isVisible(), false)
  await canvas.press('=')
  await page.locator('.wc-chart[data-following=false]').waitFor()
  await paint(page)
  const pitch = candles => {
    const gaps = candles.slice(1).map((body, i) => body.x - candles[i].x).sort((a, b) => a - b)
    return gaps[Math.floor(gaps.length / 2)]
  }
  assert.ok(pitch(await renderedCandles(canvas)) > pitch(current))
  await canvas.press('PageUp')
  await paint(page)
  const pannedTime = await page.locator('.wc-time').innerText()
  assert.ok(pannedTime < '10:39 UTC')
  // Backward navigation requests the page before the earliest loaded minute.
  const requests = () => historyRequests.map(url => url.searchParams.get('end_date'))
  await until(() => historyRequests.length >= 2)
  const requestedPages = [null, values.at(-1).datetime]
  assert.deepEqual(requests(), requestedPages)

  // The first live snapshot must preserve the position of candles already in view.
  const panned = await renderedCandles(canvas)
  assert.ok(panned.length >= 4)
  upstream.accept()
  upstream.quote(5, 100000)
  upstream.quote(66, 100001)
  await page.locator('.wc-chart[data-status=unverified][data-following=false]').waitFor()
  assert.equal(await page.locator('.wc-time').innerText(), pannedTime)
  assert.deepEqual(await renderedCandles(canvas), panned)
  assert.deepEqual(await canvas.boundingBox(), box)

  await canvas.press('End')
  await page.locator('.wc-chart[data-following=true]').waitFor()
  // Neither timeframe change should request any additional minute data.
  for (const [frame, bar] of [
    ['5m', ['99999.00', '100001.00', '99998.00', '100000.00', '–']],
    ['15m', ['99988.00', '100001.00', '99987.00', '100000.00', '–']],
  ]) {
    await button(page, frame).tap()
    await paint(page)
    assert.equal(await quality.innerText(), 'Mixed')
    assert.deepEqual(await reading(page), bar)
    await assertLayout(page)
  }
  assert.deepEqual(requests(), requestedPages)
  assert.equal(frameTypes.filter(type => type === 'minutes').length, 1)
})

test('only changed digits roll with the quote, including 9 to 0 and back', { timeout }, async t => {
  const { page, next } = await setup(t)
  const socket = await next()
  socket.accept()
  const price = page.locator('#quote-price')
  // Freeze rolls on insertion so the samples don't depend on wall-clock timing.
  await price.evaluate(el => {
    new MutationObserver(() => {
      for (const roll of el.getAnimations({ subtree: true })) {
        if (roll.playState === 'running') roll.pause()
      }
    }).observe(el, { childList: true, subtree: true })
  })
  let second = 5
  async function quote(value, expected) {
    const stamp = new Date((minute + second) * 1000).toISOString()
    socket.quote(second++, value)
    // The provider time still changes when the rounded price is unchanged.
    await page.locator(`#quote-time[datetime="${stamp}"]`).waitFor()
    assert.equal(await price.innerText(), expected)
    return price.evaluate(el => el.getAnimations({ subtree: true }).map(roll => {
      const { delay, duration } = roll.effect.getTiming()
      const y = fraction => {
        roll.currentTime = delay + duration * fraction
        return roll.effect.target.getBoundingClientRect().y
      }
      const start = y(0), middle = y(.5), end = y(1)
      roll.finish()
      return {
        steps: Math.round((end - start) / el.getBoundingClientRect().height),
        eased: Math.abs(middle - start) > Math.abs(end - middle),
      }
    }))
  }
  assert.deepEqual(await quote(47708.291, '$47,708.29'), [])
  assert.deepEqual(await quote(47708.29, '$47,708.29'), [])
  // Only the dollar units and the last cent change. The latter passes through 0 and 1.
  for (const [value, text, direction] of [[47709.22, '$47,709.22', 1], [47708.29, '$47,708.29', -1]]) {
    const rolls = await quote(value, text)
    assert.deepEqual(rolls.map(roll => direction * roll.steps).sort(), [1, 3])
    assert.ok(rolls.every(roll => roll.eased))
    await paint(page)
  }
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.deepEqual(await quote(47709.22, '$47,709.22'), [])
})

test('waiting, history, preview and observed prices keep the plot and guide in place', { timeout }, async t => {
  const pending = Promise.withResolvers()
  const { page, next } = await setup(t, { phone: true, fetchHistory: () => pending.promise })
  const socket = await next()
  const positions = async () => {
    const result = []
    for (const width of [320, 350, 360, 640]) {
      await page.setViewportSize({ width, height: 800 })
      await paint(page)
      await assertLayout(page)
      result.push(await page.locator('.wc-main, .guide').evaluateAll(nodes => nodes.map(el => el.getBoundingClientRect().y)))
    }
    return result
  }
  const initial = await positions()
  pending.resolve(historyResponse([historyBar(-1, 100000, 100007, 99998, 100005)]))
  await page.locator('.wc-quality').filter({ hasText: 'History' }).waitFor()
  assert.deepEqual(await positions(), initial)
  socket.accept()
  for (let i = 0; i < 60; i++) socket.quote(0, 100000 + i / 100)
  await page.locator('#quote-price').filter({ hasText: /^\$100,000\.59$/ }).waitFor()
  assert.deepEqual(await positions(), initial)
  socket.quote(60, 100001)
  await page.locator('.wc-chart[data-status=unverified]').waitFor()
  assert.deepEqual(await positions(), initial)
})

test('a live-first pin survives late overlapping history shared by cold and warm viewers', { timeout }, async t => {
  const fetch = Promise.withResolvers()
  const { page, open, next, connections, subscriptions, historyRequests, frameTypes } = await setup(t, {
    now: () => historyTime + minuteMs + 2000, fetchHistory: () => fetch.promise,
  })
  const upstream = await next()
  await until(() => historyRequests.length === 1)
  const second = await open('/demo/')
  await until(() => connections.length === 2)
  upstream.accept()
  upstream.quote(5, 100000)
  upstream.quote(30, 100003)
  upstream.quote(60, 100001)
  await second.locator('.wc-chart[data-status=unverified]').waitFor()
  await page.locator('.wc-chart[data-status=unverified]').waitFor()
  assert.equal(subscriptions.length, 1)
  assert.equal(historyRequests.length, 1)
  const canvas = page.locator('.wc-main')
  const box = await canvas.boundingBox()
  const [bar] = await renderedCandles(canvas)
  await page.mouse.click(box.x + bar.x, box.y + box.height / 2)
  await button(page, 'Pin').click()
  await page.locator('.wc-chart[data-pinned=true]').waitFor()
  const before = await reading(page)
  assert.deepEqual(before, ['100000.00', '100003.00', '100000.00', '100003.00', '2'])

  fetch.resolve(historyResponse([
    historyBar(0, 100009, 100018, 99990, 100011),
    historyBar(-1, 100002, 100006, 99993, 100000),
  ]))
  await until(() => frameTypes.filter(type => type === 'minutes').length === 2)
  await paint(page)
  assert.equal(await page.locator('.wc-chart').getAttribute('data-pinned'), 'true')
  assert.deepEqual(await reading(page), before)
  assert.match(await page.locator('.wc-candle-source').innerText(), /Published OHLC.*Pinned quotes/)
  assert.equal(await page.locator('.wc-recording-prices').innerText(), '2 quotes · High 100003.00 · Low 100000.00')
  assert.equal((await renderedCandles(canvas)).length, 2)
  await second.reload()
  await until(() => frameTypes.filter(type => type === 'minutes').length === 3)
  await second.locator('.wc-chart[data-status=unverified]').waitFor()
  assert.equal((await renderedCandles(second.locator('.wc-main'))).length, 2)
  assert.equal(historyRequests.length, 1)
  assert.equal(subscriptions.length, 1)
})

test('warm reload keeps published candle boundaries when the relay restores sparse quotes', { timeout }, async t => {
  const { page, next, historyRequests, frameTypes } = await setup(t, {
    now: () => historyTime + 2 * minuteMs,
    fetchHistory: async () => historyResponse([
      historyBar(0, 100000, 100010, 100000, 100006),
      historyBar(1, 100006, 100007, 100001, 100002),
    ]),
  })
  const first = await next()
  await page.locator('.wc-quality').filter({ hasText: /^History$/ }).waitFor()
  first.accept()
  for (const [second, value] of [[5, 100000], [5, 100010], [65, 100006], [65, 100003], [120, 100001]]) {
    first.quote(second, value)
  }
  await until(() => frameTypes.includes('event'))
  await button(page, 'Disconnect').click()
  await until(() => first.closed)
  await page.reload()
  const resumed = await next(1)
  const canvas = page.locator('.wc-main')
  await page.locator('.wc-quality').filter({ hasText: /^History$/ }).waitFor()
  const cached = await renderedCandles(canvas)
  assert.deepEqual(cached.map(bar => bar.color), ['up', 'down'])
  const latest = ['100006.00', '100007.00', '100001.00', '100002.00', '–']
  assert.deepEqual(await reading(page), latest)
  resumed.accept()
  resumed.quote(120, 100002)
  await page.locator('.wc-chart[data-status=unverified]').waitFor()
  await paint(page)
  assert.equal(historyRequests.length, 1)
  assert.deepEqual(await renderedCandles(canvas), cached)
  assert.deepEqual(await renderedCoverage(canvas, cached.map(({ x }) => x)), [
    { hatch: false, marker: null },
    { hatch: false, marker: null },
  ])
  assert.deepEqual(await reading(page), latest)
  const box = await canvas.boundingBox()
  await page.mouse.move(box.x + cached[0].x, box.y + box.height / 2)
  await paint(page)
  assert.deepEqual(await reading(page), ['100000.00', '100010.00', '100000.00', latest[0], '–'])
  await page.mouse.move(0, 0)
  resumed.quote(180, 100003)
  await page.locator('.wc-time').filter({ hasText: '10:44 UTC' }).waitFor()
  assert.deepEqual(await reading(page), ['100001.00', '100002.00', '100001.00', '100002.00', '2'])
  assert.equal((await renderedCandles(canvas)).length, 3)
})

test('reconnect displays stale cached candles immediately and keeps history if streaming fails', { timeout }, async t => {
  let now = historyTime
  let fetches = 0
  const refresh = Promise.withResolvers()
  const { page, next, historyRequests, frameTypes } = await setup(t, {
    now: () => now,
    fetchHistory: async () => ++fetches === 1
      ? historyResponse([historyBar(-1, 100005, 100007, 100000, 100001)])
      : refresh.promise,
  })
  const first = await next()
  await page.locator('.wc-quality').filter({ hasText: /^History$/ }).waitFor()
  const cached = await reading(page)
  await button(page, 'Disconnect').click()
  await until(() => first.closed)
  assert.deepEqual(await reading(page), cached)
  now += 5 * minuteMs
  await button(page, 'Reconnect').click()
  const resumed = await next(1)
  await page.locator('.wc-quality').filter({ hasText: /^Stale history$/ }).waitFor()
  await page.locator('#market-notice').filter({ hasText: /stale history/i }).waitFor()
  assert.equal(historyRequests.length, 2)
  assert.deepEqual(await reading(page), cached)
  assert.equal((await renderedCandles(page.locator('.wc-main'))).length, 1)
  refresh.resolve(historyResponse([historyBar(4, 100008, 100010, 100006, 100009)]))
  await page.locator('.wc-quality').filter({ hasText: /^History$/ }).waitFor()
  assert.deepEqual(await reading(page), ['100008.00', '100010.00', '100006.00', '100009.00', '–'])
  resumed.onerror()
  await page.locator('#market-notice').filter({ hasText: /price feed is unavailable/i }).waitFor()
  assert.deepEqual(await reading(page), ['100008.00', '100010.00', '100006.00', '100009.00', '–'])
  assert.ok(!frameTypes.some(type => ['quote', 'snapshot', 'event', 'heartbeat'].includes(type)))
  assert.equal(historyRequests.length, 2)
})

for (const [failure, fetchHistory] of [
  ['HTTP 429', async () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } })],
  ['malformed history', async () => historyResponse([historyBar(-1, 100, 98, 97, 101)])],
  ['history timeout', async (url, { signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(new Response(null, { status: 503 })), { once: true })
  })],
]) {
  test(failure + ' leaves the quote stream usable and reports history failure', { timeout }, async t => {
    const { page, next, frameTypes, historyRequests, connections } = await setup(t, {
      fetchHistory, historyTimeoutMs: 250,
    })
    const upstream = await next()
    await page.locator('#market-notice').filter({ hasText: 'History unavailable' }).waitFor()
    assert.equal(historyRequests.length, 1)
    assert.ok(frameTypes.includes('history-error'))
    upstream.accept()
    upstream.quote(6, 100001)
    await page.getByText('$100,001.00', { exact: true }).waitFor()
    upstream.quote(7, 100002)
    await page.locator('.wc-chart[data-status=unverified]').waitFor()
    assert.deepEqual(await reading(page), ['100001.00', '100001.00', '100001.00', '100001.00', '1'])
    assert.equal(connections.length, 1)
  })
}

test('disconnecting and closing the last viewer cancel in-flight history', { timeout }, async t => {
  const requests = []
  const { page, next, historyRequests, frameTypes } = await setup(t, {
    historyIdleMs: 10,
    fetchHistory(url, { signal }) {
      const fetch = Promise.withResolvers()
      requests.push({ ...fetch, signal })
      return fetch.promise
    },
  })
  const first = await next()
  await until(() => requests.length === 1)
  await button(page, 'Disconnect').click()
  await page.locator('#connection').filter({ hasText: /^Offline$/ }).waitFor()
  await until(() => first.closed && requests[0].signal.aborted)
  requests[0].resolve(historyResponse([historyBar(-1, 10, 13, 9, 12)]))
  await paint(page)
  assert.equal((await renderedCandles(page.locator('.wc-main'))).length, 0)
  assert.equal(frameTypes.includes('minutes'), false)
  await button(page, 'Reconnect').click()
  const second = await next(1)
  await until(() => requests.length === 2)
  await page.close()
  await until(() => second.closed && requests[1].signal.aborted)
  requests[1].resolve(historyResponse([historyBar(-1, 20, 24, 19, 22)]))
  assert.equal(historyRequests.length, 2)
  assert.equal(frameTypes.includes('minutes'), false)
})

test('an unconfigured server only exposes terminal setup, even with a legacy hash', { timeout }, async t => {
  const { page, subscriptions, connections, historyRequests } = await setup(t, { configured: false, phone: true, path: '/demo/#replay' })
  const status = page.locator('#connection').filter({ hasText: /^Setup needed$/ })
  await status.waitFor()
  await page.locator('#setup').waitFor()
  assert.match(await page.locator('#setup').innerText(), /npm run setup:key/)
  assert.match(await page.locator('#setup-message').innerText(), /terminal only/)
  assert.equal(await page.locator('input, form, .wc-chart').count(), 0)
  await assertLayout(page)
  const checked = page.waitForResponse(response => new URL(response.url()).pathname === '/config')
  await button(page, 'Check connection').tap()
  assert.deepEqual(await (await checked).json(), { twelveData: false })
  await status.waitFor()
  assert.ok(await page.locator('#setup').isVisible())
  assert.equal(await page.locator('.wc-chart, #replay, #scenario').count(), 0)
  assert.deepEqual(connections, [])
  assert.deepEqual(subscriptions, [])
  assert.deepEqual(historyRequests, [])
})

test('live preview, closed quotes, gaps and corrections survive a legacy hash and reconnect', { timeout }, async t => {
  const { page, connections, next } = await setup(t)
  const upstream = await next()
  await page.locator('#market').waitFor()
  assert.equal(await page.locator('#twelve, #replay, #scenario, #reset').count(), 0)
  assert.equal(new URL(connections[0]).pathname, '/twelve')
  upstream.accept()
  upstream.quote(0, 100000)
  upstream.quote(0, 100000.501)
  await page.getByText('$100,000.50', { exact: true }).waitFor()
  assert.equal(await page.locator('#quote-time').getAttribute('datetime'), '2025-05-01T10:42:00.000Z')
  assert.equal(await page.locator('#quote-count, #quote-strip').count(), 0)
  assert.equal(await page.getByText('Arrivals in this tab', { exact: true }).count(), 0)
  await page.locator('.wc-chart[data-status=loading]').waitFor()
  assert.ok(await page.locator('.wc-reading').isHidden())
  upstream.quote(1, 100000.3)
  await page.locator('.wc-chart[data-status=unverified]').waitFor()
  assert.deepEqual(await reading(page), ['100000.00', '100000.50', '100000.00', '100000.50', '2'])
  assert.equal(await page.locator('.wc-quality').innerText(), 'Forming')
  for (const [sec, value] of [[2, 100003], [3, 99997], [5, 100000], [60, 100000.7]]) upstream.quote(sec, value)
  await page.locator('.wc-quality').filter({ hasText: /^Sparse quotes$/ }).waitFor()
  const canvas = page.locator('.wc-main')
  await canvas.press('ArrowLeft')
  await canvas.press('Enter')
  const inspector = page.getByRole('region', { name: 'Candle inspector' })
  const recordedPrices = inspector.locator('.wc-recording-prices')
  const assertRecording = (count, low) => recordedPrices.filter({
    hasText: `${count} quotes · High 100003.00 · Low ${low}`,
  }).waitFor()
  await assertRecording(6, '99997.00')
  assert.equal(await inspector.locator('.wc-recording-coverage').innerText(), '5 of 60 seconds with quotes')
  assert.equal(await inspector.locator('.wc-results, .wc-question, .wc-hit, [data-level]').count(), 0)
  assert.doesNotMatch(await inspector.innerText(), /which came first|compare (?:price )?levels|(upper|lower) seen first/i)
  assert.deepEqual(await reading(page), ['100000.00', '100003.00', '99997.00', '100000.00', '6'])
  assert.match(await page.locator('.wc-reading').innerText(), /Quotes/)
  assert.deepEqual(await page.locator('.wc-gap').allTextContents(), ['Gap 10:42:04', 'Gap 10:42:06–10:42:59'])
  assert.match(await page.locator('#market .coverage').innerText(), /unverified coverage/i)
  await button(page, 'Pin').click()
  const pinned = await page.locator('.wc-chart[data-pinned=true]').elementHandle()
  await page.evaluate(() => new Promise(resolve => {
    window.addEventListener('hashchange', resolve, { once: true })
    location.hash = '#replay'
  }))
  await paint(page)
  assert.ok(await pinned.evaluate(node => node.isConnected && node.dataset.pinned === 'true'))
  assert.ok(await page.locator('#market').isVisible())
  assert.equal(await page.locator('.wc-symbol').innerText(), 'BTC/USD')
  assert.equal(connections.length, 1)
  await assertLayout(page)
  await button(page, 'Disconnect').click()
  await until(() => upstream.closed)
  await page.locator('.wc-chart[data-status=stale][data-pinned=true]').waitFor()
  await button(page, 'Reconnect').click()
  const resumed = await next(1)
  resumed.accept()
  resumed.quote(61, 100001)
  await page.locator('.wc-chart[data-status=unverified][data-pinned=true]').waitFor()
  resumed.quote(1, 99996)
  await assertRecording(7, '99996.00')
  assert.equal(await page.locator('#quote-price').innerText(), '$100,001.00')
  assert.equal(await page.locator('#quote-time').getAttribute('datetime'), '2025-05-01T10:43:01.000Z')
  assert.match(await page.locator('.wc-changes-summary').innerText(), /quote count changed/)
  await page.locator('.wc-change').click()
  await page.locator('.wc-extra').filter({ hasText: 'Quotes 1 → 2' }).waitFor()
  assert.match(await page.locator('.wc-extra').innerText(), /Low 100000\.30 → 99996\.00/)
  await button(page, 'As seen').press('Space')
  await assertRecording(6, '99997.00')
  assert.equal(await button(page, 'As seen').getAttribute('aria-pressed'), 'true')
  await button(page, 'Now').press('Enter')
  await assertRecording(7, '99996.00')
  assert.equal(await button(page, 'Now').getAttribute('aria-pressed'), 'true')
  assert.doesNotMatch(await page.locator('.wc-chart').innerText(), /Volume|OHLCV/)
  assert.ok(!(await page.content()).includes(key))
  await page.setViewportSize(narrow.viewport)
  await paint(page)
  await assertLayout(page)
})

test('rejection requires Retry and Disconnect cancels backoff', { timeout }, async t => {
  const { page, subscriptions, next } = await setup(t, { phone: true })
  const first = await next()
  first.emit({ event: 'subscribe-status', status: 'error', message: key })
  await page.locator('#market-notice').filter({ hasText: 'Subscription declined' }).waitFor()
  await delay(850)
  assert.equal(subscriptions.length, 1)
  await button(page, 'Retry').tap()
  const second = await next(1)
  second.accept()
  second.quote(10, 100000.51)
  second.quote(31, 100000.52)
  second.quote(60, 100000.53)
  await page.locator('.wc-chart[data-status=unverified]').waitFor()
  await page.locator('.wc-main').press('ArrowLeft')
  await page.locator('.wc-main').press('Enter')
  await page.locator('.wc-recording-coverage').filter({ hasText: '2 of 60 seconds with quotes' }).waitFor()
  assert.equal(await page.locator('.wc-recording-note').innerText(), 'Prices before 10:42:10 UTC are unknown.')
  await button(page, 'Gap 10:42:00–10:42:09').waitFor()
  await assertLayout(page)
  second.onerror()
  await page.getByText('Reconnecting', { exact: true }).waitFor()
  await button(page, 'Disconnect').tap()
  await page.locator('#connection').filter({ hasText: /^Offline$/ }).waitFor()
  await delay(850)
  assert.equal(subscriptions.length, 2)
})

test('sixty seconds of local arrival time cannot advance a repeated provider timestamp', { timeout }, async t => {
  const { page, connections, next } = await setup(t, { clock: true })
  const peer = await next()
  peer.accept()
  peer.quote(5, 100000)
  await page.locator('#quote-price').filter({ hasText: /^\$100,000\.00$/ }).waitFor()
  const time = page.locator('#quote-time')
  const stamp = await time.getAttribute('datetime')
  assert.equal(stamp, '2025-05-01T10:42:05.000Z')
  await page.clock.fastForward(61_000)
  peer.quote(5, 100001)
  await page.locator('#quote-price').filter({ hasText: /^\$100,001\.00$/ }).waitFor()
  await paint(page)
  assert.equal(await time.getAttribute('datetime'), stamp)
  assert.match(await time.innerText(), /10:42:05 UTC/)
  assert.match(await page.locator('#market-notice').innerText(), /later provider timestamp/)
  assert.equal(await page.locator('.wc-chart').getAttribute('data-status'), 'loading')
  assert.ok(await page.locator('.wc-reading').isHidden())
  peer.quote(66, 100002)
  await page.locator('.wc-chart[data-status=unverified]').waitFor()
  assert.deepEqual(await reading(page), ['100000.00', '100001.00', '100000.00', '100001.00', '2'])
  assert.equal(await page.locator('.wc-quality').innerText(), 'Sparse quotes')
  assert.equal(connections.length, 1)
  await page.clock.fastForward(11_000)
  await until(() => peer.closed)
  await page.locator('.wc-chart[data-status=stale]').waitFor()
})

test('a shortened history leaves the pin stale until Start fresh explicitly discards it', { timeout }, async t => {
  const start = minute * 1000
  const slots = Array.from({ length: 60 }, (_, i) => ({
    startMs: start + i * 1000, open: 100, high: 100, low: 100, close: 100, volume: 1,
  }))
  let initial = true
  const { page, subscriptions } = await setup(t, {
    phone: true,
    async beforeOpen(page) {
      await page.routeWebSocket(/\/twelve$/, ws => {
        const history = initial ? slots : slots.slice(-2)
        ws.send(JSON.stringify({ type: 'snapshot', data: {
          symbol: 'BTC/USD', epoch: initial ? 'original' : 'restarted', seq: history.length,
          fromMs: history[0].startMs, closedBeforeMs: start + 60_000, slots: history,
        } }))
        initial = false
      })
    },
  })
  await page.locator('.wc-chart[data-status=unverified]').waitFor()
  const chart = page.locator('.wc-main')
  await chart.press('ArrowLeft')
  await chart.press('Enter')
  await button(page, 'Pin').tap()
  await page.locator('[data-pinned=true]').waitFor()
  await button(page, 'Disconnect').tap()
  await button(page, 'Reconnect').tap()
  await page.locator('#market-notice').filter({ hasText: 'History rejected' }).waitFor()
  await page.locator('.wc-chart[data-status=stale][data-pinned=true]').waitFor()
  assert.equal((await reading(page)).at(-1), '60')
  await assertLayout(page)
  await button(page, 'Start fresh').tap()
  await page.locator('.wc-chart[data-status=unverified][data-pinned=false]').waitFor()
  assert.equal((await reading(page)).at(-1), '2')
  assert.equal(subscriptions.length, 0)
})
