import assert from 'node:assert/strict'
import { FOCUS, MINUTE, SERIES } from '../fixtures/minutes.mjs'
import { action, assertLayout, button, read, screenshot, stable } from './interactions.mjs'

const start = FOCUS - 42 * MINUTE
const end = FOCUS + MINUTE
const referenceLevel = '100.60'

async function dragLevel(page, plot, metrics, fromPrice, toPrice, touch) {
  await plot.scrollIntoViewIfNeeded()
  const box = await plot.boundingBox()
  const y = price => box.y + (metrics.max - price) * metrics.plotHeight / (metrics.max - metrics.min)
  const from = { x: box.x + metrics.plotWidth * 0.5, y: y(fromPrice) }
  const to = { x: from.x + 4, y: y(toPrice) }
  if (touch) {
    const cdp = await page.context().newCDPSession(page)
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } finally {
      await cdp.detach()
    }
  } else {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 4 })
    await page.mouse.up()
  }
}

export async function breakoutFeatures(page, name, touch) {
  await page.reload()
  const api = await page.evaluateHandle(async () => (await import('/tests/acceptance/fixture.js')).mountBreakout())
  const plot = page.locator('.wc-main')
  const price = page.getByRole('spinbutton', { name: 'Breakout level' })
  const reading = page.locator('.wc-breakout-reading')
  const previous = action(page, 'previous-breakout')
  const next = action(page, 'next-breakout')
  const activate = locator => touch ? locator.tap() : locator.click()
  const counts = async () => {
    await read(api)
    return Promise.all(['approaches', 'confirmed', 'held'].map(async label =>
      Number(await page.locator('.wc-' + label).innerText())))
  }
  const alignedLevel = async () => {
    const level = Number(await price.inputValue())
    const ticks = level / SERIES.tickSize
    assert.ok(Math.abs(ticks - Math.round(ticks)) < 1e-8, 'Dragged level must align to the symbol tick')
    return level
  }
  const editPrice = async value => { await price.fill(value); await price.press('Enter') }
  const pinned = page.locator('.wc-chart[data-pinned=true][data-minute="09:58"]' +
    '[data-range-start-ms="' + start + '"][data-range-end-ms="' + end + '"]')
  const expectMarker = async (minute, outcome, position) => {
    await reading.filter({ hasText: '10:' + minute + ' UTC' }).waitFor()
    assert.equal(await reading.getAttribute('data-outcome'), outcome)
    const text = await reading.innerText()
    assert.match(text, new RegExp('\\b' + position + ' of 6\\b'))
    assert.match(text, new RegExp('\\b' + outcome + '\\b', 'i'))
  }
  const pickMarker = async minute => {
    const m = await read(api)
    const position = { x: (start + (minute + .5) * MINUTE - m.leftMs) * m.plotWidth / m.spanMs,
      y: (m.max - Number(referenceLevel)) * m.plotHeight / (m.max - m.min) }
    if (touch) await plot.tap({ position })
    else await plot.click({ position })
  }

  await activate(button(page, 'Pin'))
  const before = await api.evaluate(driver => driver.measure())
  await pinned.waitFor()
  const toggle = action(page, 'breakout')
  await page.getByRole('switch', { name: 'Breakouts', exact: true }).waitFor()
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  if (touch) await activate(toggle)
  else await toggle.press('Space')
  await editPrice(referenceLevel)
  assert.deepEqual(await counts(), [6, 2, 1])
  assert.equal(await toggle.getAttribute('aria-checked'), 'true')
  assert.match(await page.locator('.wc-breakout-basis').innerText(), /1m evidence/)

  const help = action(page, 'breakout-help')
  const definition = page.locator('.wc-breakout-definition')
  await page.getByRole('button', { name: 'Breakout rules', exact: true }).waitFor()
  const definitionId = await definition.getAttribute('id')
  assert.ok(definitionId)
  assert.equal(await help.getAttribute('aria-controls'), definitionId)
  assert.equal(await help.getAttribute('aria-expanded'), 'false')
  await definition.waitFor({ state: 'hidden' })
  await expectMarker('13', 'held', 1)
  await assertLayout(page)
  await screenshot(page, name + 'Breakout')
  if (touch) await activate(help)
  else await help.press('Enter')
  assert.equal(await help.getAttribute('aria-expanded'), 'true')
  await definition.waitFor()
  assert.match(await definition.innerText(), /a touch in the next minute counts as an approach/i)
  await assertLayout(page)
  if (touch) await activate(help)
  else {
    await page.keyboard.press('Escape')
    assert.ok(await help.evaluate(node => node === document.activeElement))
  }
  assert.equal(await help.getAttribute('aria-expanded'), 'false')
  await definition.waitFor({ state: 'hidden' })
  stable(before, await read(api))
  await pinned.waitFor()

  await pickMarker(13)
  await expectMarker('13', 'held', 1)
  assert.equal(await previous.getAttribute('aria-disabled'), 'true')
  if (touch) await activate(next)
  else await next.press('Enter')
  await expectMarker('22', 'failed', 2)
  assert.match(await reading.innerText(), /confirmed.*failed to hold/i)
  for (const [index, minute] of ['24', '25', '41', '42'].entries()) {
    await activate(next)
    await expectMarker(minute, 'unconfirmed', index + 3)
  }
  assert.equal(await next.getAttribute('aria-disabled'), 'true')
  stable(before, await read(api))
  await pinned.waitFor()
  for (const minutes of [5, 15, 1]) {
    await activate(button(page, minutes + 'm'))
    await page.locator('.wc-chart[data-timeframe-ms="' + minutes * MINUTE + '"]').waitFor()
    await pinned.waitFor()
    await expectMarker('42', 'unconfirmed', 6)
    assert.deepEqual(await counts(), [6, 2, 1])
  }

  const beforeDrag = await read(api)
  stable(before, beforeDrag)
  await dragLevel(page, plot, beforeDrag, Number(referenceLevel), 100.803, touch)
  const dragged = await read(api)
  const draggedLevel = await alignedLevel()
  assert.ok(Math.abs(draggedLevel - 100.8) <= SERIES.tickSize + 1e-8, 'Unexpected dragged level: ' + draggedLevel)
  assert.deepEqual(await counts(), [6, 1, 0])
  stable(beforeDrag, dragged)
  await pinned.waitFor()

  await editPrice(referenceLevel)
  assert.deepEqual(await counts(), [6, 2, 1])
  if (!touch) {
    await price.press('ArrowUp')
    await price.press('Enter')
    assert.equal(Number(await price.inputValue()), 100.61)
    await editPrice('100.605')
    assert.equal(await price.getAttribute('aria-invalid'), 'true')
    await price.press('Escape')
    assert.equal(Number(await price.inputValue()), 100.61)
    await editPrice(referenceLevel)
  }
  await activate(action(page, 'breakout-down'))
  assert.deepEqual(await counts(), [4, 2, 2])
  await activate(action(page, 'breakout-up'))
  assert.deepEqual(await counts(), [6, 2, 1])
  await pickMarker(22)
  await expectMarker('22', 'failed', 2)
  await activate(previous)
  await expectMarker('13', 'held', 1)
  stable(beforeDrag, await read(api))
  await pinned.waitFor()
  await assertLayout(page)

  const edge = await api.evaluate(driver => driver.raiseContextHigh())
  assert.equal(edge.accepted, true)
  const topTicks = edge.metrics.max / SERIES.tickSize
  const visibleTicks = Math.floor(topTicks)
  assert.equal(Math.round(topTicks), visibleTicks + 1, 'Fixture must round the top edge outward')
  await dragLevel(page, plot, edge.metrics, Number(referenceLevel), edge.metrics.max + .05, touch)
  const atEdge = await read(api)
  const edgeLevel = await alignedLevel()
  assert.equal(Math.round(edgeLevel / SERIES.tickSize), visibleTicks, 'Dragged level must stay in the plot')
  stable(beforeDrag, atEdge)
  await dragLevel(page, plot, atEdge, edgeLevel, 100.803, touch)
  stable(beforeDrag, await read(api))
  assert.ok(Math.abs(await alignedLevel() - 100.8) <= SERIES.tickSize + 1e-8, 'The edge level must remain draggable')
  assert.deepEqual(await counts(), [6, 1, 0])
  await editPrice(referenceLevel)
  await pickMarker(13)
  await expectMarker('13', 'held', 1)
  await pinned.waitFor()

  if (!touch) {
    const corrected = await api.evaluate((driver, ms) => driver.removeMinute(ms), start + 14 * MINUTE)
    assert.equal(corrected.accepted, true)
    stable(beforeDrag, corrected.metrics)
    await expectMarker('13', 'unknown', 1)
    assert.match(await reading.innerText(), /missing close/i)
    assert.deepEqual(await counts(), [6, 2, 0])
    const rejected = await api.evaluate(driver => driver.rejectRecovery())
    assert.equal(rejected.accepted, false)
    stable(beforeDrag, rejected.metrics)
    await pinned.waitFor()
    await expectMarker('13', 'unknown', 1)
    assert.deepEqual(await counts(), [6, 2, 0])
  }
  await activate(page.getByRole('heading', { name: 'Breakouts', exact: true }))
  await price.waitFor({ state: 'hidden' })
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  await pinned.waitFor()
  stable(beforeDrag, await read(api))
  return { utcWindow: '10:00–10:43', approaches: 6, confirmed: 2, held: 1, draggedLevel, edgeLevel,
    directionSwitch: true, rangeAndPinPreserved: true, correctedHoldAndRejectedRecovery: !touch }
}
