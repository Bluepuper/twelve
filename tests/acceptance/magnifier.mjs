import assert from 'node:assert/strict'
import { FOCUS, MINUTE, SECOND } from '../fixtures/minutes.mjs'
import { action, assertLayout, button, read, screenshot, stable } from './interactions.mjs'

const rangeStart = FOCUS - 42 * MINUTE
const rangeEnd = FOCUS + MINUTE
const target = rangeStart + 15 * MINUTE
const timeframe = 15 * MINUTE

async function point(locator, x, y) {
  const box = await locator.boundingBox()
  assert.ok(box, 'Gesture surface must be visible')
  return { x: box.x + x * box.width, y: box.y + y * box.height }
}

export async function magnifierFeatures(page, name, touch) {
  await page.reload()
  const api = await page.evaluateHandle(async () => (await import('/tests/acceptance/fixture.js')).mountMagnifier())
  const activate = locator => touch ? locator.tap() : locator.click()
  const plot = page.locator('.wc-main')
  const dialog = page.getByRole('dialog', { name: 'Candle magnifier' })
  const slider = dialog.getByRole('slider')
  const open = action(page, 'magnify')
  const close = action(page, 'close-magnifier')
  const previous = action(page, 'previous-candle')
  const next = action(page, 'next-candle')
  const time = dialog.locator('.wc-magnifier-time')
  const prices = dialog.locator('.wc-magnifier-prices')
  const coverage = dialog.locator('.wc-magnifier-coverage')
  const seconds = action(page, 'magnifier-seconds')
  const preserved = ms => page.locator('.wc-chart[data-pinned=true][data-minute="09:59"]' +
    '[data-range-start-ms="' + rangeStart + '"][data-range-end-ms="' + rangeEnd + '"]' +
    '[data-timeframe-ms="' + ms + '"]')
  const setFrame = async minutes => {
    await activate(button(page, minutes + 'm'))
    await preserved(minutes * MINUTE).waitFor()
    return read(api)
  }
  const before = await read(api)
  const plotRect = () => plot.evaluate(el => {
    const { left, top, width, height } = el.getBoundingClientRect()
    return [left + scrollX, top + scrollY, width, height]
  })
  const beforeRect = await plotRect()
  const sameChart = async () => {
    await preserved(timeframe).waitFor()
    stable(before, await read(api))
    assert.deepEqual(await plotRect(), beforeRect)
  }
  const at = label => time.filter({ hasText: label + ' UTC' }).waitFor()
  const numbers = async () => (await prices.innerText()).match(/\d+\.\d+/g)?.map(Number) ?? []
  const plotPosition = (metrics, ms) => ({
    x: (ms - metrics.leftMs) * metrics.plotWidth / metrics.spanMs,
    y: metrics.plotHeight * .16,
  })
  const slot = index => point(slider, (index + .5) / 15, .5)
  const select = async (start, metrics = before) => {
    await plot.scrollIntoViewIfNeeded()
    const position = plotPosition(metrics, start + metrics.timeframeMs / 2)
    if (touch) await plot.tap({ position })
    else await plot.click({ position })
  }

  await select(target)
  await open.waitFor()
  if (touch) await open.tap()
  else await open.press('Enter')
  await dialog.waitFor()
  await at('10:15')
  assert.deepEqual(await numbers(), [100.96, 100.97, 100.59, 100.66])
  assert.match(await coverage.innerText(), /candle high/i)
  assert.match(await coverage.innerText(), /history/i)
  assert.match(await dialog.locator('.wc-magnifier-breakout').innerText(), /100\.60.*7 reached.*3 closed above/i)
  assert.equal(await slider.getAttribute('aria-valuemax'), '15')
  assert.ok(await slider.evaluate(el => el === document.activeElement))
  await seconds.waitFor({ state: 'hidden' })
  await sameChart()
  await assertLayout(page)
  await screenshot(page, name + 'Magnifier')

  const cdp = touch ? await page.context().newCDPSession(page) : null
  const contact = (type, where) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: where ? [{ ...where, id: 8 }] : [],
  })
  try {
    if (touch) {
      await slider.scrollIntoViewIfNeeded()
      await contact('touchStart', await slot(1))
      await at('10:16')
      await contact('touchMove', await slot(4))
      await at('10:19')
      await contact('touchEnd')
    } else {
      let reached = 0
      let closedAbove = 0
      for (let i = 0; i < 15; i++) {
        const { x, y } = await slot(i)
        await page.mouse.move(x, y)
        await at('10:' + (15 + i))
        assert.equal(await slider.getAttribute('aria-valuenow'), String(i + 1))
        const bar = await numbers()
        assert.equal(bar.length, 4)
        if (bar[1] >= 100.60) reached++
        if (bar[3] > 100.60) closedAbove++
      }
      assert.deepEqual([reached, closedAbove], [7, 3])
      assert.match(await coverage.innerText(), /candle low/i)
    }

    await slider.press('Home')
    await at('10:15')
    await slider.press('ArrowLeft')
    await at('10:14')
    assert.match(await coverage.innerText(), /candle high/i)
    await activate(next)
    await at('10:29')
    assert.ok(await next.isDisabled())
    assert.ok(await slider.evaluate(el => el === document.activeElement), 'Focus must remain in the magnifier after Next becomes disabled')
    await activate(previous)
    await at('10:14')
    await slider.press('Home')
    await at('10:00')
    assert.match(await coverage.innerText(), /candle low/i)
    await seconds.waitFor()
    await slider.press('ArrowRight')
    await at('10:01')
    assert.match(await coverage.innerText(), /candle low/i)
    await seconds.waitFor({ state: 'hidden' })
    await slider.press('ArrowLeft')
    await activate(seconds)
    await at('10:00:00')
    assert.equal(await slider.getAttribute('aria-valuemax'), '60')
    for (let i = 0; i < 5; i++) await slider.press('ArrowRight')
    await at('10:00:05')
    assert.match(await coverage.innerText(), /missing|unobserved/i)
    assert.deepEqual(await numbers(), [])
    await sameChart()

    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await sameChart()
    await plot.scrollIntoViewIfNeeded()
    const onPlot = async (ms, metrics = before) => {
      const { x, y } = plotPosition(metrics, ms)
      const box = await plot.boundingBox()
      assert.ok(box, 'Gesture surface must be visible')
      return { x: box.x + x, y: box.y + y }
    }
    const down = async ({ x, y }) => {
      if (touch) await contact('touchStart', { x, y })
      else {
        await page.mouse.move(x, y)
        await page.mouse.down()
      }
    }
    const move = ({ x, y }) => touch ? contact('touchMove', { x, y }) : page.mouse.move(x, y)
    const up = () => touch ? contact('touchEnd') : page.mouse.up()
    await down(await onPlot(target + 7.5 * MINUTE))
    await dialog.waitFor()
    await move(await onPlot(rangeStart + 13.5 * MINUTE))
    await at('10:13')
    await move(await onPlot(target + 5.5 * MINUTE))
    await at('10:20')
    await up()
    await sameChart()

    const correction = await api.evaluate((driver, ms) => driver.removeMinute(ms), target + 5 * MINUTE)
    assert.equal(correction.accepted, true)
    await at('10:20')
    assert.match(await coverage.innerText(), /missing minute/i)
    assert.deepEqual(await numbers(), [])
    assert.equal(await slider.getAttribute('aria-valuemax'), '15')
    await sameChart()

    const preview = await api.evaluate((driver, ms) => driver.previewAt(ms), target + 5 * MINUTE + 15 * SECOND)
    assert.equal(preview.accepted, true)
    stable(before, preview.metrics)
    await at('10:20')
    assert.match(await coverage.innerText(), /missing minute/i)
    await slider.press('ArrowRight')
    await at('10:21')
    await slider.press('ArrowLeft')
    await at('10:20')
    assert.deepEqual(await numbers(), [])
    await activate(close)
    await dialog.waitFor({ state: 'hidden' })
    await sameChart()

    await select(rangeStart)
    await plot.press('m')
    await at('10:00')
    assert.ok(await previous.isEnabled())
    assert.ok(await next.isDisabled())
    await slider.press('End')
    await at('10:14')
    for (const key of ['ArrowRight', 'PageDown']) {
      await slider.press(key)
      await read(api)
      assert.equal(await time.innerText(), '10:14 UTC')
    }
    await activate(close)
    await select(target)
    await page.locator('.wc-time').filter({ hasText: '10:15 UTC' }).waitFor()
    await page.locator('.wc-quality').filter({ hasText: 'Forming' }).waitFor()
    await plot.press('m')
    await page.locator('.wc-pin-notice').filter({ hasText: 'Choose a closed 15m candle' }).waitFor()
    await dialog.waitFor({ state: 'hidden' })
    await open.waitFor({ state: 'hidden' })
    await sameChart()

    // Leave the magnifier closed while a quick drag resumes the plot's pan.
    await plot.scrollIntoViewIfNeeded()
    const from = await point(plot, .42, .16)
    await down(from)
    await move({ x: from.x + 45, y: from.y })
    await up()
    const panned = await read(api)
    assert.ok(panned.leftMs < before.leftMs && !panned.following)
    assert.equal(panned.spanMs, before.spanMs)
    await dialog.waitFor({ state: 'hidden' })
    await preserved(timeframe).waitFor()

    const five = await setFrame(5)
    const bounds = dialog.locator('.wc-magnifier-bounds')
    const fiveMinuteBounds = async range => {
      await bounds.filter({ hasText: range + ' UTC' }).waitFor()
      assert.equal(await slider.getAttribute('aria-valuemax'), '5')
    }

    await plot.scrollIntoViewIfNeeded()
    await down(await onPlot(target + 2.5 * MINUTE, five))
    await dialog.waitFor()
    await fiveMinuteBounds('10:15–10:20')
    assert.equal(await slider.getAttribute('aria-label'), 'Minute in 5m candle')
    assert.match(await dialog.locator('.wc-magnifier-summary').innerText(), /5 × 1m/)
    assert.match(await dialog.locator('.wc-magnifier-breakout').innerText(), /Full 5m.*100\.60.*3 reached.*2 closed above/i)
    assert.deepEqual(await numbers(), [100.96, 100.97, 100.59, 100.66])
    await move(await onPlot(rangeStart + 13.5 * MINUTE, five))
    await at('10:13')
    await fiveMinuteBounds('10:10–10:15')
    await up()
    await assertLayout(page)
    await activate(close)

    await select(target, five)
    await activate(open)
    await fiveMinuteBounds('10:15–10:20')
    await screenshot(page, name + 'Magnifier5m')
    await slider.scrollIntoViewIfNeeded()
    const inside = await point(slider, .5, .5)
    if (touch) {
      await contact('touchStart', inside)
      await contact('touchEnd')
    } else {
      await page.mouse.move(inside.x, inside.y)
    }
    await at('10:17')
    assert.equal(await slider.getAttribute('aria-valuenow'), '3')
    await slider.press('End')
    await at('10:19')
    assert.equal(await slider.getAttribute('aria-valuenow'), '5')
    await activate(dialog.getByRole('button', { name: 'Previous 5m candle' }))
    await at('10:14')
    await fiveMinuteBounds('10:10–10:15')
    await activate(dialog.getByRole('button', { name: 'Next 5m candle' }))
    await at('10:19')
    await activate(close)

    await select(target + 5 * MINUTE, five)
    await page.locator('.wc-quality').filter({ hasText: 'Forming' }).waitFor()
    await plot.press('m')
    await page.locator('.wc-pin-notice').filter({ hasText: 'Choose a closed 5m candle' }).waitFor()
    await dialog.waitFor({ state: 'hidden' })
    await open.waitFor({ state: 'hidden' })

    await select(rangeStart, five)
    await plot.press('m')
    await at('10:00')
    await fiveMinuteBounds('10:00–10:05')
    await activate(seconds)
    await at('10:00:00')
    assert.equal(await slider.getAttribute('aria-valuemax'), '60')
    await activate(seconds)
    await at('10:00')
    await preserved(5 * MINUTE).waitFor()
    stable(five, await read(api))

    await setFrame(1)
    await fiveMinuteBounds('10:00–10:05')
    await slider.press('PageDown')
    await at('10:05')
    await fiveMinuteBounds('10:05–10:10')
    await setFrame(15)
    await fiveMinuteBounds('10:05–10:10')
    await activate(close)
    await dialog.waitFor({ state: 'hidden' })
    await preserved(timeframe).waitFor()
  } finally {
    if (cdp) await cdp.detach()
  }

  return { slots: 15, reached: 7, closedAbove: 3, repeatedLows: ['10:00', '10:01'],
    missingMinute: '10:20', missingSecond: '10:00:05', formingParentExcluded: true,
    rangeAndPinPreserved: true, navigationResumed: true,
    fiveMinute: { slots: 5, entry: ['hold', 'button', 'm'], formingParentExcluded: true,
      openAcrossTimeframes: [5, 1, 15] } }
}
