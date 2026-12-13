import assert from 'node:assert/strict'
import { FOCUS, MINUTE, SECOND } from '../fixtures/minutes.mjs'
import { action, answer, assertLayout, button, candle, error, expectedBar, fixture, ink, labelsFit,
  pin, read, reading, screenshot, stable } from './interactions.mjs'

export async function touch(page) {
  const api = await fixture(page)
  const cdp = await page.context().newCDPSession(page)
  const box = await page.locator('.wc-main').boundingBox()
  const touch = (type, ...xs) => cdp.send('Input.dispatchTouchEvent', { type,
    touchPoints: xs.map((x, id) => ({ x: box.x + x, y: box.y + 85, id: id + 1 })) })
  const capture = await page.locator('.wc-main').evaluateHandle(el => {
    const ids = new Set()
    let cancels = 0
    el.addEventListener('pointerdown', e => ids.add(e.pointerId))
    el.addEventListener('pointercancel', () => cancels++)
    return () => ({ held: [...ids].filter(id => el.hasPointerCapture(id)).length, cancels })
  })
  const m = await read(api)
  const x = Math.round(candle(m, FOCUS))
  await touch('touchStart', x)
  await page.waitForFunction(() => document.querySelector('.wc-price').textContent.startsWith('Pointer '))
  assert.deepEqual(await reading(page), expectedBar)
  const expected = (m.max - 85 * (m.max - m.min) / m.plotHeight).toFixed(2)
  assert.equal(await page.locator('.wc-price').textContent(), 'Pointer ' + expected)
  await touch('touchMove', Math.round(candle(m, FOCUS - MINUTE)))
  await read(api)
  assert.equal(await page.locator('.wc-time').textContent(), '10:41 UTC')
  await touch('touchCancel')
  await read(api)
  assert.equal(await page.locator('.wc-price').textContent(), '')
  assert.deepEqual(await capture.evaluate(get => get()), { held: 0, cancels: 1 })
  await button(page, 'Pin').tap()
  await pin(page)
  const start = FOCUS - 49 * MINUTE
  const end = FOCUS + MINUTE
  const range = page.locator('.wc-chart[data-range=true][data-range-start-ms="' + start +
    '"][data-range-end-ms="' + end + '"]')
  await api.evaluate((a, { start, end }) => a.measure(start, end), { start, end })
  await range.waitFor()
  await touch('touchStart', 77, 197)
  await touch('touchMove', 43, 267)
  const zoom = await read(api)
  assert.equal((await capture.evaluate(get => get())).held, 2)
  const pinchError = error(m, zoom, 137, 155)
  assert(pinchError <= 1, 'Pinch anchor moved ' + pinchError + ' CSS px')
  assert(Math.abs(zoom.spanMs / m.spanMs - 120 / 224) < .002)
  stable(zoom, await api.evaluate(a => a.advance(1)))
  await touch('touchEnd')
  await touch('touchStart', 100)
  await touch('touchMove', 179)
  await page.locator('.wc-main.wc-dragging').waitFor()
  await touch('touchCancel')
  await page.locator('.wc-main.wc-dragging').waitFor({ state: 'detached' })
  const result = await capture.evaluate(get => get())
  assert.deepEqual(result, { held: 0, cancels: 2 })
  const pan = await read(api)
  assert(!pan.following && pan.leftMs < zoom.leftMs)
  await page.setViewportSize({ width: 844, height: 390 })
  const landscape = await api.evaluate(a => a.advance(1))
  stable(pan, landscape)
  assert.equal(landscape.width, 844)
  assert.equal(landscape.dpr, 3)
  await pin(page)
  await assertLayout(page)
  await page.setViewportSize({ width: 390, height: 844 })
  stable(pan, await api.evaluate(a => a.advance(1)))
  await pin(page)
  await range.waitFor()
  await assertLayout(page)

  // A swipe starting on the readout should scroll the page and leave the plot still.
  await page.setViewportSize({ width: 390, height: 540 })
  await page.evaluate(() => scrollTo(0, 0))
  const beforeScroll = await read(api)
  const readout = await page.locator('.wc-reading').boundingBox()
  const outside = (type, offset) => cdp.send('Input.dispatchTouchEvent', { type,
    touchPoints: offset === undefined ? [] : [{ x: readout.x + 16, y: readout.y + 10 - offset, id: 42 }] })
  await outside('touchStart', 0)
  for (const offset of [25, 60, 90, 125]) await outside('touchMove', offset)
  await outside('touchEnd')
  await page.waitForFunction(() => scrollY > 50)
  const outsideChartScrollCssPx = await page.evaluate(() => scrollY)
  stable(beforeScroll, await read(api))
  return { rangeUnchanged: true, longPressPrice: expected, pinchErrorCssPx: pinchError, ...result, landscapeWidth: landscape.width,
    landscapeDpr: landscape.dpr, restoredPortrait: true, outsideChartScrollCssPx }
}

const axes = frame => frame.labels.filter(({ text }) => /^\d+\.\d+$|^\d\d:\d\d:\d\d$|^UTC$/.test(text))

// A narrow outlier must leave a visible mark even among 900 bars. Inspect
// the pixels in the marker row, independently of the text list and hit rank.
export async function marker(page, kind, count = 900) {
  const positions = await page.locator('.wc-strip').evaluate((canvas, kind) => {
    const ctx = canvas.getContext('2d')
    const ratio = canvas.height / canvas.getBoundingClientRect().height
    const row = ctx.getImageData(0, Math.round(canvas.height - 46 * ratio), canvas.width, 1).data
    const x = []
    for (let i = 0; i < row.length; i += 4) {
      const [r, g, b] = row.slice(i, i + 3)
      if (r > 150 && r - g > 60 && (kind === 'correction' ? g - b > 45 : g - b < 30)) x.push((i / 4 + 0.5) / ratio)
    }
    return x
  }, kind)
  const width = (await page.locator('.wc-strip').boundingBox()).width
  const maxWidth = Math.max(4, width / count + 1)
  assert(positions.length && positions.at(-1) - positions[0] <= maxWidth, 'Expected one visible ' + kind + ' marker')
  return (positions[0] + positions.at(-1)) / 2
}

export async function dense(page, kind) {
  const api = await fixture(page, kind)
  const initial = await api.evaluate(a => a.initial)
  const start = Math.floor(FOCUS / 900_000) * 900_000
  const hits = kind === 'adjacent' ? [451, 452] : [451, 696]
  assert.equal(initial.upper.observedMs, start + hits[0] * SECOND)
  assert.equal(initial.lower.observedMs, start + hits[1] * SECOND)
  await page.locator('.wc-chart[data-timeframe-ms="900000"]').waitFor()
  assert.equal(await page.locator('.wc-interval').textContent(), '15m candle · 1s bars')
  const width = (await page.locator('.wc-strip').boundingBox()).width
  const first = (await ink(api)).strip
  const observation = { slots: 900, stripWidthCssPx: width, screenshot: kind + '.png' }
  if (kind === 'adjacent') {
    assert.equal(first.dots.length, 2)
    observation.hitCentersCssPx = first.dots.map(([x]) => x)
    assert.equal(Math.floor(first.dots[0][0]), Math.floor(first.dots[1][0]))
    assert.deepEqual(await page.locator('.wc-hit').allTextContents(), ['1Upper 10:37:31', '2Lower 10:37:32'])
  } else if (kind === 'gap') {
    assert.equal(initial.reason, 'missing-coverage')
    assert(!initial.upper.firstProven && !initial.lower.firstProven)
    assert.match(await page.locator('.wc-reason').textContent(), /Missing coverage/)
    assert.equal(await page.locator('.wc-gap').textContent(), 'Gap 10:37:29')
  } else {
    assert.equal(initial.first, 'upper')
    await api.evaluate(a => a.revise())
    await answer(page, 'lower')
    const now = (await ink(api)).strip
    assert.notDeepEqual(axes(now), axes(first), 'The outlier should expand the price domain')
    assert.equal(await page.locator('.wc-change').textContent(), '10:37:29 Low 99.80 → 96.25')
    await button(page, 'As seen').tap()
    await answer(page, 'upper')
    const seen = (await ink(api)).strip
    assert.deepEqual(axes(seen), axes(now), 'Shared guide positions changed across versions')
    observation.sharedGuides = axes(seen).map(({ text, x, y }) => ({ text, x, y }))
    await button(page, 'Now').tap()
  }
  const verdict = { adjacent: 'upper', gap: 'unknown', correction: 'lower' }[kind]
  await answer(page, verdict)
  if (kind !== 'adjacent') observation.markerXCssPx = await marker(page, kind)
  const times = await page.locator('.wc-event').evaluateAll(items => items.map(b => +b.dataset.eventMs))
  assert.deepEqual(times, times.toSorted((a, b) => a - b))
  labelsFit((await ink(api)).strip, width)
  await assertLayout(page)
  await screenshot(page, kind)
  const focus = kind === 'adjacent' ? ['.wc-hit.wc-upper', '.wc-hit.wc-lower'] :
    [kind === 'correction' ? '.wc-change' : '.wc-gap']
  observation.focusedSeconds = []
  for (const selector of focus) {
    const item = page.locator(selector)
    const ms = Number(await item.getAttribute('data-event-ms'))
    const t = new Date(ms).toISOString().slice(11, 19)
    await item.tap()
    await page.getByText('Focused on ' + t + ' UTC', { exact: true }).waitFor()
    assert.equal(await item.getAttribute('aria-pressed'), 'true')
    const focused = (await ink(api)).strip
    assert.equal(focused.focus.length, 1)
    assert(focused.focus[0][2] >= 16, 'Focused second has no usable width')
    labelsFit(focused, width)
    await answer(page, verdict)
    await assertLayout(page)
    observation.focusedSeconds.push(t)
    await action(page, 'close-focus').tap()
    await page.locator('.wc-focus').waitFor({ state: 'hidden' })
  }
  return observation
}
