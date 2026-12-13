import assert from 'node:assert/strict'
import { FOCUS, MINUTE, SECOND, TIE } from '../fixtures/minutes.mjs'

const read = handle => handle.evaluate(api => api.read())
const ink = handle => handle.evaluate(api => api.ink())
const action = (page, name) => page.locator('[data-action="' + name + '"]')
const button = (page, name) => page.getByRole('button', { name, exact: true })
const answer = (page, first) => page.locator('.wc-answer[data-first="' + first + '"]').waitFor()
const pin = page => page.locator('.wc-chart[data-pinned="true"][data-minute="10:42"]').waitFor()
const candle = (m, time) => (time + m.timeframeMs / 2 - m.leftMs) * m.plotWidth / m.spanMs
const anchor = (m, x) => m.leftMs + x * m.spanMs / m.plotWidth
const error = (before, after, x, newX = x) =>
  Math.abs((anchor(before, x) - after.leftMs) * after.plotWidth / after.spanMs - newX)
const stable = (a, b) => {
  for (const key of ['leftMs', 'spanMs', 'following']) assert.equal(a[key], b[key], key + ' moved')
}
const levels = page => page.locator('.wc-level input').evaluateAll(inputs => inputs.map(el => el.valueAsNumber))
const reading = page => page.locator('.wc-reading b').allTextContents()
const expectedBar = ['100.00', '101.40', '98.60', '100.30', '60']
async function screenshot(page, name) {
  // Let the browser's transient native tap highlight fade before capture.
  await page.waitForTimeout(350)
  await page.screenshot({ path: 'test-results/browser/' + name + '.png', fullPage: true })
}

async function fixture(page, kind = 'minute') {
  return page.evaluateHandle(async k => (await import('/tests/acceptance/fixture.js')).mount(k), kind)
}

async function assertLayout(page) {
  const defects = await page.evaluate(() => {
    const problems = []
    if (document.documentElement.scrollWidth > innerWidth) problems.push('Page wider than viewport')
    for (const el of document.querySelectorAll('button, input, .wc-event span, .wc-title, .wc-answer, canvas')) {
      const rect = el.getBoundingClientRect()
      if (!rect.width || !rect.height) continue
      if (rect.left < -1 || rect.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1) {
        problems.push('Clipped ' + el.className + ' ' + el.textContent)
      }
      if (el instanceof HTMLCanvasElement &&
        (el.width !== Math.round(rect.width * devicePixelRatio) || el.height !== Math.round(rect.height * devicePixelRatio))) {
        problems.push('Incorrect backing store on ' + el.className)
      }
    }
    return problems
  })
  assert.deepEqual(defects, [])
}

function labelsFit(ink, width) {
  for (const a of ink.labels) {
    assert(a.left >= -1 && a.right <= width + 1, 'Label outside canvas ' + a.text)
    for (const b of ink.labels) {
      if (a !== b && Math.abs(a.y - b.y) < 11) {
        assert(a.left >= b.right || b.left >= a.right, 'Overlapping labels ' + a.text + ' and ' + b.text)
      }
    }
  }
}

async function assertVersion(page, seen) {
  await answer(page, seen ? 'upper' : 'lower')
  assert.equal(await page.locator('.wc-first-time').innerText(), seen ? '10:42:12 UTC' : '10:42:06 UTC')
  assert.equal(await page.locator('.wc-comparison').innerText(), seen
    ? 'Now · Lower first at 10:42:06' : 'As seen · Upper first at 10:42:12')
  assert.equal(await action(page, 'seen').getAttribute('aria-pressed'), String(seen))
  assert.equal(await action(page, 'now').getAttribute('aria-pressed'), String(!seen))
  assert.deepEqual(await levels(page), [101, 99])
  assert.deepEqual(await page.locator('.wc-hit').allTextContents(), seen
    ? ['1Upper 10:42:12', '2Lower 10:42:36'] : ['1Lower 10:42:06', '2Upper 10:42:12'])
  assert.deepEqual(await page.locator('.wc-change').allTextContents(), ['10:42:06 Low 99.80 → 98.90'])
  assert.match(await page.locator('.wc-changes-summary').textContent(), /^1 changed second .*OHLCV unchanged/)
  assert.deepEqual(await reading(page), expectedBar)
}

async function keyboard(page) {
  const api = await fixture(page)
  const canvas = page.locator('.wc-main')
  await canvas.focus()
  await canvas.press('ArrowLeft')
  await canvas.press('Enter')
  await answer(page, 'unknown')
  assert.match(await page.locator('.wc-reason').textContent(), /same second/)
  assert.equal(await page.locator('.wc-first-time').textContent(), '')
  assert.equal(await page.locator('.wc-comparison').textContent(), '')
  await canvas.press('ArrowRight')
  await canvas.press('Enter')
  await answer(page, 'upper')
  await button(page, 'Pin').press('Space')
  await pin(page)
  const pinned = await read(api)
  const revised = await api.evaluate(a => a.revise())
  stable(pinned, revised)
  await assertVersion(page, false)
  const before = await page.locator('.wc-strip').screenshot()
  const duplicate = await api.evaluate(a => a.duplicate())
  assert.equal(duplicate.draws, revised.draws)
  assert.deepEqual(await page.locator('.wc-strip').screenshot(), before)
  await button(page, 'As seen').press('Enter')
  await assertVersion(page, true)
  await page.keyboard.press('Tab')
  assert.equal(await action(page, 'now').evaluate(el => el === document.activeElement), true)
  await page.keyboard.press('Space')
  await assertVersion(page, false)
  const upper = page.getByRole('spinbutton', { name: 'Upper level' })
  const lower = page.getByRole('spinbutton', { name: 'Lower level' })
  await upper.fill('101.005')
  await upper.press('Enter')
  assert.equal(await upper.getAttribute('aria-invalid'), 'true')
  await upper.press('Escape')
  assert.deepEqual(await levels(page), [101, 99])
  for (const [field, value] of [[upper, '102'], [lower, '98']]) {
    await field.fill(value)
    await field.press('Enter')
  }
  await answer(page, 'neither')
  assert.equal(await page.locator('.wc-first-time').textContent(), '')
  assert.equal(await page.locator('.wc-comparison').textContent(), '')
  await button(page, 'As seen').press('Enter')
  await page.locator('[data-action=seen][aria-pressed=true]').waitFor()
  await answer(page, 'neither')
  assert.deepEqual(await levels(page), [102, 98])
  await button(page, 'Restore levels').press('Enter')
  await assertVersion(page, true)
  await canvas.press('PageUp')
  const panned = await read(api)
  assert(!panned.following && panned.leftMs < pinned.leftMs)
  await canvas.press('=')
  assert((await read(api)).spanMs < panned.spanMs)
  await canvas.press('End')
  assert((await read(api)).following)
  await api.evaluate(a => a.replace())
  assert.match(await page.locator('.wc-pin-notice').textContent(), /series changed/)
  assert.equal(await page.locator('.wc-sheet').isVisible(), false)
  await page.reload()
  const fill = await page.evaluateHandle(async () => (await import('./fixture.js')).mountPartialPin())
  const summary = page.locator('.wc-changes-summary')
  await answer(page, 'unknown')
  assert.equal(await summary.textContent(), 'No changes since pinning')
  await fill.evaluate(backfill => backfill())
  await answer(page, 'upper')
  assert.match(await summary.textContent(), /Minute open resolved.*Pinned observations unchanged.*Order unknown → Upper seen first/)
  assert.equal(await page.locator('.wc-change').count(), 0)
  assert.equal(await page.locator('.wc-comparison').textContent(), 'As seen · Order unknown')
  await button(page, 'As seen').press('Enter')
  await answer(page, 'unknown')
  assert.equal(await page.locator('.wc-comparison').textContent(), 'Now · Upper seen first at 10:42:25')
  assert.match(await page.locator('.wc-reason').textContent(), /provisional/)
  return { duplicateAdditionalDraws: duplicate.draws - revised.draws, invalidTickRejected: true,
    editedBothVersions: [102, 98], restored: [101, 99], seriesChangeAnnounced: true, outsidePinBackfill: true }
}

async function mouse(page) {
  const api = await fixture(page)
  const box = await page.locator('.wc-main').boundingBox()
  const m = await read(api)
  const y = Math.round(box.y + m.plotHeight * .37)
  const move = start => page.mouse.move(Math.round(box.x + candle(m, start)), y)
  await move(TIE)
  await page.mouse.click(Math.round(box.x + candle(m, TIE)), y)
  await answer(page, 'unknown')
  await move(FOCUS)
  await read(api)
  assert.deepEqual(await reading(page), expectedBar)
  const value = (m.max - (y - box.y) * (m.max - m.min) / m.plotHeight).toFixed(2)
  assert.equal(await page.locator('.wc-price').textContent(), 'Pointer ' + value)
  const crosshair = (await ink(api)).main.labels
  assert.equal(crosshair.at(-2).text, value)
  assert.equal(crosshair.at(-1).text, '10:42')
  const crosshairError = Math.abs(crosshair.at(-1).x - candle(m, FOCUS))
  assert(crosshairError <= 1)
  await page.mouse.click(Math.round(box.x + candle(m, FOCUS)), y)
  await answer(page, 'upper')
  await button(page, 'Pin').click()
  await pin(page)
  const x = Math.round(.38 * m.plotWidth)
  await page.mouse.move(box.x + x, y)
  await page.mouse.wheel(0, -155)
  await page.locator('.wc-chart[data-following=false]').waitFor()
  const zoomed = await read(api)
  assert(zoomed.spanMs < m.spanMs && zoomed.spanMs > 6 * MINUTE)
  const zoomError = error(m, zoomed, x)
  assert(zoomError <= 1, 'Wheel anchor moved ' + zoomError + ' CSS px')
  await page.mouse.down()
  await page.mouse.move(box.x + x + 167, y, { steps: 5 })
  const dragged = await read(api)
  assert(error(zoomed, dragged, x, x + 167) <= 1)
  const updated = await api.evaluate(a => a.advance(61))
  assert.equal(updated.frontierMs, dragged.frontierMs + 61 * SECOND)
  stable(dragged, updated)
  stable(updated, await api.evaluate(a => a.revise()))
  await page.mouse.up()
  await button(page, 'As seen').click()
  await assertVersion(page, true)
  await button(page, 'Now').click()
  await assertVersion(page, false)
  for (const tf of [5, 15, 1]) {
    await button(page, tf + 'm').click()
    const next = await api.evaluate(a => a.advance(1))
    assert.equal(next.timeframeMs, tf * MINUTE)
    assert(!next.following)
    await pin(page)
    assert.match(await page.locator('.wc-interval').textContent(), /1m candle .*1s bars/)
  }
  await button(page, 'Go live').click()
  const live = await read(api)
  const followed = await api.evaluate(a => a.advance(60))
  assert(live.following && followed.following)
  assert.equal(followed.leftMs - live.leftMs, MINUTE)
  assert(followed.visibleCount <= Math.ceil(followed.spanMs / MINUTE) + 3)
  await assertLayout(page)
  await api.evaluate(a => a.expire())
  assert.match(await page.locator('.wc-pin-notice').textContent(), /history expired/)
  await api.evaluate(a => a.revise())
  assert.equal(await page.locator('.wc-chart').getAttribute('data-pinned'), 'false')
  assert.equal(await page.locator('.wc-sheet').isVisible(), false)
  return { expiryAnnounced: true, expectedPointerPrice: value, actualPointerPrice: crosshair.at(-2).text, crosshairErrorCssPx: crosshairError,
    zoomErrorCssPx: zoomError, updatesDuringDrag: 61, goLiveAdvanceMs: followed.leftMs - live.leftMs,
    visibleBuckets: followed.visibleCount, spanMs: followed.spanMs }
}

async function flat(page) {
  const api = await fixture(page, 'flat')
  const m = await read(api)
  assert(m.min < 100 && m.max > 100)
  await answer(page, 'neither')
  labelsFit((await ink(api)).main, m.width)
  await assertLayout(page)
  await screenshot(page, 'flat')
  const box = await page.locator('.wc-main').boundingBox()
  for (const [n, status] of [[4, 'Incomplete'], [2, 'No trades']]) {
    await page.mouse.click(box.x + candle(m, FOCUS - n * MINUTE), box.y + 50)
    await read(api)
    assert.equal(await page.locator('.wc-quality').textContent(), status)
    assert.deepEqual(await reading(page), ['–', '–', '–', '–', '–'])
    assert.match(await page.locator('.wc-pin-notice').textContent(), /no observed prices/i)
  }
  return { min: m.min, max: m.max, missing: 'Incomplete', empty: 'No trades', screenshot: 'flat.png' }
}

async function iframe(page) {
  await page.evaluate(() => {
    const f = document.createElement('iframe')
    f.src = './fixture.html'
    f.width = '760'
    f.height = '900'
    document.body.append(f)
  })
  const frame = page.frames().find(f => f.parentFrame())
  await frame.waitForSelector('main', { state: 'attached' })
  const api = await fixture(frame)
  await button(frame, 'Pin').click()
  await pin(frame)
  const original = await read(api)
  assert.equal(original.width, 760)
  for (const width of [320, 1040]) {
    await page.locator('iframe').evaluate((el, w) => { el.width = String(w) }, width)
    const m = await api.evaluate(a => a.advance(1))
    assert.equal(m.width, width)
    await assertLayout(frame)
    await pin(frame)
  }
  const hidden = await api.evaluate(a => a.collapse(true))
  const after = await api.evaluate(a => a.advance(1))
  assert.equal(after.draws, hidden.draws)
  const canvas = frame.locator('.wc-main')
  await canvas.dispatchEvent('keydown', { key: 'PageUp' })
  for (const type of ['pointerdown', 'pointerup']) {
    await canvas.dispatchEvent(type, { pointerId: 55, pointerType: 'mouse', clientX: 70, clientY: 125 })
  }
  const restored = await api.evaluate(a => a.collapse(false))
  stable(original, restored)
  assert.equal(await frame.locator('.wc-pin-notice').textContent(), '')
  assert.equal(await frame.locator('.wc-price').textContent(), '')
  assert.equal(restored.frontierMs, original.frontierMs + 3000)
  assert(restored.draws > after.draws)
  await pin(frame)
  const client = await page.context().newCDPSession(page)
  const { width, height } = page.viewportSize()
  await client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false })
  // Chromium CDP's DPR override alone does not dispatch a media-query or
  // resize event in this fixed-size frame. Exercise the documented host hook.
  await api.evaluate(a => a.collapse(false))
  await frame.waitForFunction(() => devicePixelRatio === 2 && document.querySelector('.wc-main').width === 2080)
  await assertLayout(frame)
  return { widths: [760, 320, 1040], hiddenDraws: after.draws - hidden.draws, dprAfterExplicitResize: [1, (await read(api)).dpr] }
}

export { mouse, keyboard, flat, iframe, fixture, read, ink, assertLayout, labelsFit, assertVersion, screenshot,
  action, button, answer, pin, candle, error, stable, reading, expectedBar }
