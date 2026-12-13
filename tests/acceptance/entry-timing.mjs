import assert from 'node:assert/strict'
import { FOCUS, MINUTE, SERIES } from '../fixtures/minutes.mjs'
import { action, assertLayout, button, read, screenshot, stable } from './interactions.mjs'

const start = FOCUS - 42 * MINUTE
const end = FOCUS + MINUTE
const replayOutcomes = [
  ...Array(15).fill('upper'), ...Array(16).fill('lower'), ...Array(12).fill('unknown'),
]

async function drag(page, plot, from, to, touch) {
  await plot.scrollIntoViewIfNeeded()
  const box = await plot.boundingBox()
  const point = ([x, y]) => ({ x: box.x + x, y: box.y + y })
  const origin = point(from), destination = point(to)
  if (touch) {
    const cdp = await page.context().newCDPSession(page)
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [origin] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [destination] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } finally {
      await cdp.detach()
    }
  } else {
    await page.mouse.move(origin.x, origin.y)
    await page.mouse.down()
    await page.mouse.move(destination.x, destination.y, { steps: 4 })
    await page.mouse.up()
  }
}

export async function entryTimingFeatures(page, name, touch) {
  await page.reload()
  const api = await page.evaluateHandle(async () => (await import('/tests/acceptance/fixture.js')).mountBreakout())
  const activate = locator => touch ? locator.tap() : locator.click()
  const chart = page.locator('.wc-chart')
  const explorer = page.locator('.wc-explorer')
  const plot = explorer.locator('.wc-explorer-plot')
  const collapse = action(page, 'toggle-explorer')
  const toggle = page.getByRole('switch', { name: 'Entry timing', exact: true })
  const breakout = page.getByRole('switch', { name: 'Breakouts', exact: true })
  const lower = page.getByRole('spinbutton', { name: 'Lower price', exact: true })
  const upper = page.getByRole('spinbutton', { name: 'Upper price', exact: true })
  const apply = action(page, 'apply-entry-timing')
  const previous = action(page, 'previous-entry-minute')
  const next = action(page, 'next-entry-minute')
  const strip = page.locator('.wc-entry-strip')
  const cells = strip.locator('button.wc-entry-cell')
  const reading = page.locator('.wc-entry-reading')
  const applied = page.locator('.wc-entry-applied strong')
  const pinned = page.locator('.wc-chart[data-pinned=true][data-minute="09:58"]' +
    '[data-range-start-ms="' + start + '"][data-range-end-ms="' + end + '"]')
  const outcomes = () => cells.evaluateAll(nodes => nodes.map(node => node.dataset.outcome))
  const summary = () => api.evaluate(driver => driver.getEntryTiming())
  const levels = async () => [Number(await lower.inputValue()), Number(await upper.inputValue())]
  const plotData = () => plot.evaluate(node => ({ ...node.dataset, height: node.clientHeight }))
  const explorerWindow = async () => {
    const { leftMs, spanMs } = await plotData()
    return [Number(leftMs), Number(spanMs)]
  }

  async function expectReading(minute, outcome, words, reason) {
    const utc = '10:' + String(minute).padStart(2, '0') + ' UTC'
    await reading.locator('.wc-entry-time').filter({ hasText: utc }).waitFor()
    assert.equal(await reading.getAttribute('data-outcome'), outcome)
    assert.match(await reading.locator('.wc-entry-outcome').innerText(), words)
    assert.match(await reading.locator('.wc-entry-evidence').innerText(),
      outcome === 'neither' ? /complete coverage/i : /1m evidence/i)
    if (reason) assert.match(await reading.locator('.wc-entry-reason').innerText(), reason)
    assert.equal(await cells.nth(minute).getAttribute('aria-pressed'), 'true')
    assert.equal(await strip.locator('.wc-entry-cell[aria-pressed=true]').count(), 1)
  }

  await activate(button(page, 'Pin'))
  await explorer.waitFor({ state: 'hidden' })
  const before = await read(api)
  stable(before, await api.evaluate(driver => driver.measure()))
  await pinned.waitFor()
  await plot.waitFor()
  assert.equal(await collapse.getAttribute('aria-expanded'), 'true')
  assert.deepEqual(await explorerWindow(), [start, end - start])
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  assert.equal(await summary(), null)
  if (touch) await activate(toggle)
  else await toggle.press('Space')
  await lower.fill('99')
  await upper.fill('101')
  if (touch) await activate(apply)
  else await upper.press('Enter')
  await read(api)
  assert.equal(await toggle.getAttribute('aria-checked'), 'true')
  assert.equal(await breakout.getAttribute('aria-checked'), 'false')
  assert.deepEqual(await outcomes(), replayOutcomes)
  assert.deepEqual(await applied.allTextContents(), ['99.00', '101.00'])
  assert.equal(await strip.evaluate(node => node.scrollWidth > node.clientWidth), touch)
  assert.equal(await page.locator('.wc-entry-overflow').isVisible(), touch)
  const replay = await summary()
  assert.deepEqual(replay.cells.map(cell => cell.startMs), replayOutcomes.map((_, index) => start + index * MINUTE))
  assert.deepEqual(replay.cells.map(cell => cell.outcome), replayOutcomes)
  assert.match(await page.locator('.wc-entry-cutoff').innerText(), /10:43 UTC.*exclusive/i)

  await activate(cells.first())
  await expectReading(0, 'upper', /upper first/i, /reach|touch/i)
  assert.match(await reading.innerText(), /10:13 UTC/)
  assert.ok(await previous.isDisabled())
  await activate(next)
  await expectReading(1, 'upper', /upper first/i)
  await activate(previous)
  await expectReading(0, 'upper', /upper first/i)
  const { plotWidth, upperY, lowerY } = await plotData()
  const position = { x: Number(plotWidth) * 15.5 / replayOutcomes.length, y: (Number(upperY) + Number(lowerY)) / 2 }
  if (touch) await plot.tap({ position })
  else await plot.click({ position })
  await expectReading(15, 'lower', /lower first/i, /reach|touch/i)
  assert.match(await reading.innerText(), /10:30 UTC/)
  await activate(collapse)
  assert.equal(await collapse.getAttribute('aria-expanded'), 'false')
  await plot.waitFor({ state: 'hidden' })
  await strip.waitFor({ state: 'hidden' })
  await activate(collapse)
  await plot.waitFor()
  await expectReading(15, 'lower', /lower first/i)

  const colors = await cells.evaluateAll(nodes => [0, 15, 42].map(index => {
    const { background, borderColor, color } = getComputedStyle(nodes[index])
    return [background, borderColor, color].join('|')
  }))
  assert.equal(new Set(colors).size, colors.length, 'Entry strip outcomes need distinct visible colors')
  if (touch) {
    // Capture the current viewport so Chromium keeps the strip's horizontal scroll position.
    await explorer.evaluate(node => node.scrollIntoView({ block: 'center' }))
    await page.waitForTimeout(350)
    assert.ok(await explorer.evaluate(node => {
      const { top, bottom } = node.getBoundingClientRect()
      return top >= 0 && bottom <= innerHeight
    }), 'The phone screenshot should include the complete Explorer')
  }
  assert.ok(await strip.evaluate(node => {
    const stripBox = node.getBoundingClientRect()
    const selectedBox = node.querySelector('[aria-pressed=true]').getBoundingClientRect()
    const plotBox = document.querySelector('.wc-explorer-plot').getBoundingClientRect()
    return document.documentElement.scrollWidth <= innerWidth && stripBox.top >= plotBox.bottom &&
      stripBox.left >= 0 && stripBox.right <= innerWidth && selectedBox.left >= stripBox.left &&
      selectedBox.right <= stripBox.right
  }), 'The strip must fit below the plot and scroll the selected minute into view')
  if (touch) await page.screenshot({ path: 'test-results/browser/' + name + 'EntryTiming.png' })
  else await screenshot(page, name + 'EntryTiming')

  await activate(cells.nth(31))
  await expectReading(31, 'unknown', /unknown/i, /same minute|both levels|order|tie/i)
  assert.match(await reading.innerText(), /10:41 UTC/)
  await read(api)
  const selected = await plotData()
  assert.equal(Number(selected.entryMs), start + 31 * MINUTE)
  assert.equal(Number(selected.evidenceMs), start + 41 * MINUTE)
  if (!touch) {
    await cells.nth(31).press('End')
    await expectReading(42, 'unknown', /unknown/i)
    for (const [key, minute, label] of [
      ['ArrowRight', 42, /unknown/i], ['ArrowLeft', 41, /unknown/i],
      ['Home', 0, /upper first/i], ['ArrowLeft', 0, /upper first/i],
    ]) {
      await page.keyboard.press(key)
      await expectReading(minute, replayOutcomes[minute], label)
    }
    await page.keyboard.press('ArrowRight')
    await expectReading(1, 'upper', /upper first/i)
  }
  await activate(cells.last())
  await expectReading(42, 'unknown', /unknown/i)
  assert.ok(await next.isDisabled())
  await activate(previous)
  await expectReading(41, 'unknown', /unknown/i)
  stable(before, await read(api))
  await pinned.waitFor()

  await activate(action(page, 'explorer-zoom-in'))
  await read(api)
  const zoomed = await explorerWindow()
  assert.ok(zoomed[1] < end - start, 'Zoom must change the Explorer span')
  const zoomData = await plotData()
  const width = Number(zoomData.plotWidth)
  const middleY = (Number(zoomData.upperY) + Number(zoomData.lowerY)) / 2
  const dragRight = zoomed[0] > start
  await drag(page, plot, [width * (dragRight ? .3 : .7), middleY], [width * (dragRight ? .7 : .3), middleY], touch)
  await read(api)
  const panned = await explorerWindow()
  assert.notEqual(panned[0], zoomed[0], 'An unoccupied drag must pan the Explorer')
  assert.equal(panned[1], zoomed[1])
  for (const side of ['upper', 'lower']) {
    const other = side === 'upper' ? 'lower' : 'upper'
    const data = await plotData()
    const cross = Number(data[other + 'Y']) + (side === 'upper' ? 12 : -12)
    await drag(page, plot, [width * .25, Number(data[side + 'Y'])],
      [width * .75, Math.max(1, Math.min(data.height - 25, cross))], touch)
    await read(api)
    const updated = await summary()
    assert.equal(updated[other], replay[other], 'Dragging a boundary must keep the other boundary fixed')
    assert.notEqual(updated[side], replay[side], 'Dragging a boundary must update the applied price')
    assert.ok(updated.lower < updated.upper, 'Dragged boundaries must remain ordered')
    const ticks = updated[side] / SERIES.tickSize
    assert.ok(Math.abs(ticks - Math.round(ticks)) < 1e-8, 'The boundary must stay on a tick')
    assert.deepEqual(await levels(), [updated.lower, updated.upper])
    assert.deepEqual(await explorerWindow(), panned, 'Dragging a boundary must not pan or zoom the Explorer')
    await api.evaluate(driver => driver.setEntryTiming(101, 99))
  }
  await activate(action(page, 'explorer-fit'))
  stable(before, await read(api))
  assert.deepEqual(await explorerWindow(), [start, end - start])
  await pinned.waitFor()

  await lower.fill('101')
  await activate(apply)
  assert.ok((await lower.getAttribute('aria-invalid')) === 'true' || (await upper.getAttribute('aria-invalid')) === 'true')
  assert.deepEqual(await summary(), replay)
  assert.deepEqual(await applied.allTextContents(), ['99.00', '101.00'])
  if (touch) {
    await lower.fill('99')
    await activate(apply)
  } else {
    await lower.press('Escape')
    assert.deepEqual(await levels(), [99, 101])
    await upper.fill('101.005')
    await upper.press('Enter')
    assert.equal(await upper.getAttribute('aria-invalid'), 'true')
    assert.deepEqual(await summary(), replay)
    await upper.press('Escape')
  }
  assert.deepEqual(await levels(), [99, 101])

  await lower.fill('90')
  await upper.fill('110')
  await activate(apply)
  await activate(cells.last())
  await expectReading(42, 'neither', /neither/i, /neither|between the boundaries/i)
  await lower.fill('100')
  await activate(apply)
  await expectReading(42, 'ineligible', /ineligible/i, /open/i)

  await api.evaluate(driver => driver.setEntryTiming(101, 99))
  await activate(cells.nth(29))
  for (const minutes of [5, 15, 1]) {
    await activate(button(page, minutes + 'm'))
    await page.locator('.wc-chart[data-timeframe-ms="' + minutes * MINUTE + '"]').waitFor()
    await pinned.waitFor()
    await expectReading(29, 'lower', /lower first/i)
    assert.deepEqual(await summary(), replay)
  }

  const beforeGap = await read(api)
  const corrected = await api.evaluate((driver, ms) => driver.removeMinute(ms), start + 30 * MINUTE)
  assert.equal(corrected.accepted, true)
  stable(beforeGap, corrected.metrics)
  await expectReading(29, 'unknown', /unknown/i, /missing|gap/i)
  await activate(cells.nth(30))
  await expectReading(30, 'unknown', /unknown/i, /open/i)
  await activate(cells.nth(31))
  await expectReading(31, 'unknown', /unknown/i, /same minute|both levels|order|tie/i)
  await activate(cells.nth(14))
  await expectReading(14, 'upper', /upper first/i)
  const afterGap = await summary()
  const rejected = await api.evaluate(driver => driver.rejectRecovery())
  assert.equal(rejected.accepted, false)
  await page.locator('.wc-chart[data-status=stale]').waitFor()
  await pinned.waitFor()
  stable(beforeGap, rejected.metrics)
  assert.deepEqual(await summary(), afterGap)
  await expectReading(14, 'upper', /upper first/i)

  await activate(toggle)
  await strip.waitFor({ state: 'hidden' })
  assert.equal(await summary(), null)
  await activate(toggle)
  await strip.waitFor()
  stable(beforeGap, await api.evaluate(driver => driver.clearEntryTiming()))
  await strip.waitFor({ state: 'hidden' })
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  assert.equal(await summary(), null)
  await pinned.waitFor()
  assert.equal(await chart.getAttribute('data-timeframe-ms'), String(MINUTE))
  await assertLayout(page)

  if (!touch) {
    await api.evaluate(driver => driver.setEntryTiming(101, 99))
    await lower.fill('97.52')
    await api.evaluate(driver => driver.replaceTimingSeries())
    assert.deepEqual(await levels(), [99, 101])
    assert.equal(await lower.getAttribute('step'), '0.25')
    assert.equal(await upper.getAttribute('step'), '0.25')
    await reading.locator('.wc-entry-evidence').filter({ hasText: '10:00:02.500 UTC' }).waitFor()
    assert.deepEqual(await outcomes(), ['upper'])
    await activate(button(page, 'Clear range'))
    await toggle.waitFor({ state: 'hidden' })
    await apply.waitFor({ state: 'hidden' })
    await strip.waitFor({ state: 'hidden' })
    await explorer.waitFor({ state: 'hidden' })
    assert.equal(await summary(), null)
  }
  return { upper: 15, lower: 16, unknown: 12, neitherAndIneligible: true,
    acceptedGapAndRejectedRecovery: true, explorerSelectionAndNavigation: true, orderedBoundaryDrags: true,
    rangePinAndViewportPreserved: true }
}
