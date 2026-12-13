import assert from 'node:assert/strict'
import { FOCUS, MINUTE, SECOND } from '../fixtures/minutes.mjs'
import { action, assertLayout, read, screenshot, stable } from './interactions.mjs'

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
  const preserved = page.locator('.wc-chart[data-pinned=true][data-minute="09:59"]' +
    '[data-range-start-ms="' + rangeStart + '"][data-range-end-ms="' + rangeEnd + '"]' +
    '[data-timeframe-ms="' + timeframe + '"]')
  const before = await read(api)
  const plotRect = () => plot.evaluate(el => {
    const { left, top, width, height } = el.getBoundingClientRect()
    return [left + scrollX, top + scrollY, width, height]
  })
  const beforeRect = await plotRect()
  const sameChart = async () => {
    await preserved.waitFor()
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
  const select = async start => {
    await plot.scrollIntoViewIfNeeded()
    const position = plotPosition(before, start + timeframe / 2)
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
    const box = await plot.boundingBox()
    const onPlot = ms => {
      const { x, y } = plotPosition(before, ms)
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
    await down(onPlot(target + 7.5 * MINUTE))
    await dialog.waitFor()
    await move(onPlot(rangeStart + 13.5 * MINUTE))
    await at('10:13')
    await move(onPlot(target + 5.5 * MINUTE))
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
    await activate(close)
    await dialog.waitFor({ state: 'hidden' })
    await sameChart()

    const preview = await api.evaluate((driver, ms) => driver.previewAt(ms), target + 5 * MINUTE + 15 * SECOND)
    assert.equal(preview.accepted, true)
    stable(before, preview.metrics)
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
    await preserved.waitFor()
  } finally {
    if (cdp) await cdp.detach()
  }

  return { slots: 15, reached: 7, closedAbove: 3, repeatedLows: ['10:00', '10:01'],
    missingMinute: '10:20', missingSecond: '10:00:05', formingParentExcluded: true,
    rangeAndPinPreserved: true, navigationResumed: true }
}
