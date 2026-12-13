import assert from 'node:assert/strict'
import { marker } from './mobile.mjs'
import { action, answer, assertLayout, assertVersion, button, expectedBar, labelsFit,
  pin, reading, screenshot } from './interactions.mjs'

const ready = async page => {
  await page.locator('#connection[data-state=live]').waitFor()
  await answer(page, 'upper')
  assert.equal(await page.locator('.source span').first().textContent(), 'Synthetic replay')
  assert.deepEqual(await reading(page), expectedBar)
}
const observe = page => page.evaluateHandle(async () =>
  (await import('/tests/acceptance/fixture.js')).observeInk())
const paint = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
const timeLabels = async observed => observed.evaluate(get => get().main.labels
  .filter(label => /^\d\d:\d\d$/.test(label.text)).map(({ text, x }) => ({ text, x })))

async function scrollOutside(page) {
  const client = await page.context().newCDPSession(page)
  await page.setViewportSize({ width: 320, height: 540 })
  await page.evaluate(() => scrollTo(0, 0))
  await paint(page)
  const box = await page.locator('.wc-reading').boundingBox()
  const drag = (type, delta) => client.send('Input.dispatchTouchEvent', { type,
    touchPoints: delta === null ? [] : [{ x: box.x + 16, y: box.y + 10 - delta, id: 42 }] })
  await drag('touchStart', 0)
  for (const delta of [25, 60, 90, 125]) await drag('touchMove', delta)
  await drag('touchEnd', null)
  await page.waitForFunction(() => scrollY > 50)
  assert.equal(await page.locator('.wc-chart').getAttribute('data-following'), 'true')
  return page.evaluate(() => scrollY)
}

export async function demo(page, name, snapshots) {
  const mobile = name === 'demoTouch'
  const activate = async locator => mobile ? locator.tap() : locator.click()
  await ready(page)
  const observed = await observe(page)
  // Locate 10:42 from its painted UTC badge. Move to the previous candle
  // first to prove a real tap or click, independent of the default selection.
  await activate(button(page, '10:41'))
  await answer(page, 'unknown')
  const canvas = page.locator('.wc-main')
  const { width, height } = await canvas.boundingBox()
  const labels = await timeLabels(observed)
  const tie = labels.find(label => label.text === '10:41')
  assert(tie)
  const next = labels.find(label => label.text !== '10:41')
  const minutes = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(-2))
  // Narrow views can show only one tick. A second measured badge then
  // supplies the other end of the pitch.
  let x
  if (next) x = tie.x + (tie.x - next.x) / (minutes(tie.text) - minutes(next.text))
  else {
    await activate(button(page, '10:42'))
    await answer(page, 'upper')
    x = (await timeLabels(observed)).find(label => label.text === '10:42').x
    await activate(button(page, '10:41'))
    await answer(page, 'unknown')
  }
  const position = { x, y: height / 2 }
  if (mobile) await canvas.tap({ position })
  else await canvas.click({ position })
  await answer(page, 'upper')
  await activate(button(page, 'Pin'))
  await pin(page)
  const axes = async () => observed.evaluate(get => get().strip.labels
    .filter(({ text }) => !/^[12?] /.test(text)))
  const original = await axes()
  await activate(button(page, 'Revise 10:42:06'))
  await assertVersion(page, false)
  assert.deepEqual(await axes(), original)
  await activate(button(page, 'As seen'))
  await assertVersion(page, true)
  assert.deepEqual(await axes(), original)
  await activate(button(page, 'Now'))
  await assertVersion(page, false)
  const ink = await observed.evaluate(get => get())
  const markerX = await marker(page, 'correction', 60)
  const lowerDotX = ink.strip.dots[1][0]
  assert(Math.abs(markerX - lowerDotX) <= 1, 'Corrected second not aligned to the lower hit')
  labelsFit(ink.main, width)
  labelsFit(ink.strip, (await page.locator('.wc-strip').boundingBox()).width)
  await assertLayout(page)
  if (!mobile) await page.mouse.move(0, 0)
  await screenshot(page, name)
  const result = { screenshot: name + '.png', selectedAtX: x, candleWidthCssPx: Math.abs(x - tie.x),
    markerX, lowerDotX, sharedAxes: true, observedOHLCV: await reading(page) }
  if (mobile) result.outsideChartScrollCssPx = await scrollOutside(page)
  else {
    await button(page, 'Reset replay').click()
    await ready(page)
    assert.equal(snapshots.length, 2)
    assert.equal(await action(page, 'pin').getAttribute('aria-pressed'), 'false')
    assert.equal(await page.locator('.wc-change').count(), 0)
    assert.equal(await page.locator('.wc-chart').count(), 1)
  }
  return result
}

export async function reconnect(page, name, snapshots, nextUpdate) {
  await ready(page)
  const observed = await observe(page)
  await button(page, 'Pin').click()
  await pin(page)
  await button(page, '5m').click()
  await page.locator('.wc-chart[data-timeframe-ms="300000"]').waitFor()
  const box = await page.locator('.wc-main').boundingBox()
  const drag = async dx => {
    await page.mouse.move(box.x + 305, box.y + 120)
    await page.mouse.down()
    await page.mouse.move(box.x + 305 + dx, box.y + 120, { steps: 3 })
    await page.locator('.wc-main.wc-dragging').waitFor()
    await paint(page)
  }
  await drag(310)
  await page.mouse.up()
  await page.mouse.move(0, 0)
  await paint(page)
  const baseline = await timeLabels(observed)
  assert(baseline.length >= 3)
  await button(page, 'Disconnect').click()
  await page.getByText('Offline', { exact: true }).waitFor()
  await page.locator('.wc-chart[data-status=stale][data-following=false]').waitFor()
  await button(page, 'Revise 10:42:06').click()
  await page.getByText(/Revised offline/).waitFor()
  await pin(page)
  await answer(page, 'upper')
  assert.deepEqual(await timeLabels(observed), baseline)
  assert.equal(await page.locator('.wc-change').count(), 0)
  // Capture the transient rejection in the page before the 500–750 ms retry.
  const transition = await page.evaluateHandle(() => {
    let result
    const notice = document.querySelector('#notice')
    const observer = new MutationObserver(() => {
      if (!notice.textContent.includes('Requesting full history')) return
      const { status, minute, pinned, following } = document.querySelector('.wc-chart').dataset
      result = { status, minute, pinned, following, answer: document.querySelector('.wc-answer').textContent,
        changes: document.querySelectorAll('.wc-change').length }
      observer.disconnect()
    })
    observer.observe(notice, { childList: true })
    return () => result
  })
  await button(page, 'Reconnect').click()
  await drag(72)
  const held = await timeLabels(observed)
  assert.notDeepEqual(held, baseline)
  await page.getByText('Partial history rejected. Full history restored.', { exact: true }).waitFor()
  await answer(page, 'lower')
  await pin(page)
  const partial = await transition.evaluate(get => get())
  assert.deepEqual(partial, { status: 'stale', minute: '10:42', pinned: 'true', following: 'false',
    answer: 'Upper first', changes: 0 })
  assert.equal(snapshots.length, 3)
  assert(snapshots[0] > 120 && snapshots[1] === 10 && snapshots[2] >= snapshots[0])
  assert.deepEqual(await timeLabels(observed), held)
  // Wait for a subsequent tick on the recovered socket with the drag still held.
  await nextUpdate()
  await paint(page)
  assert.deepEqual(await timeLabels(observed), held)
  await page.mouse.up()
  await button(page, 'As seen').click()
  await assertVersion(page, true)
  await button(page, 'Now').click()
  await assertVersion(page, false)
  assert.deepEqual(await timeLabels(observed), held)
  await button(page, 'Go live').click()
  await page.locator('.wc-chart[data-following=true][data-status=live]').waitFor()
  assert.notDeepEqual(await timeLabels(observed), held)
  return { partial, recoveredAnswer: 'Lower first', liveTickWhileHeld: true, stableUtcLabelsDuringRecovery: held }
}
