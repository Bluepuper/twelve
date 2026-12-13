import assert from 'node:assert/strict'
import { FOCUS, MINUTE, SECOND, TIE } from '../fixtures/minutes.mjs'
import { breakoutFeatures } from './breakout.mjs'
import { entryTimingFeatures } from './entry-timing.mjs'
import { action, answer, assertLayout, assertVersion, button, expectedBar, fixture, ink as fixtureInk,
  labelsFit, pin, read, reading, screenshot, stable } from './interactions.mjs'
import { magnifierFeatures } from './magnifier.mjs'
import { marker } from './mobile.mjs'

const rangeStart = FOCUS - 49 * MINUTE
const rangeEnd = FOCUS + MINUTE
const canvas = page => page.locator('.wc-main')
const summary = page => page.locator('.wc-range-summary')
const preview = page => page.locator('.wc-range-preview')
const paint = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
const focusIs = locator => locator.evaluate(node => document.activeElement === node)
const clock = ms => new Date(ms).toISOString().slice(11, 16)
const minuteOf = label => Number(label.slice(0, 2)) * 60 + Number(label.slice(3, 5))
const panelText = locator => locator.innerText().then(text => text.replace(/\s+/g, ' ').trim())

async function assertBounds(page, start = rangeStart, end = rangeEnd) {
  await page.locator('.wc-chart[data-range=true][data-range-start-ms="' + start +
    '"][data-range-end-ms="' + end + '"]').waitFor()
  assert.match(await panelText(summary(page)), new RegExp(clock(start) + '.*' + clock(end) + '\\s+UTC'))
}

async function assertRangeHeadline(page) {
  await assertBounds(page)
  const headline = summary(page)
  assert.match(await panelText(headline.locator('.wc-return:visible')), /\b0\.00%/)
  assert.match(await panelText(headline.locator('.wc-drawdown:visible')), /[−-]1\.79%/)
  assert.match(await panelText(headline.locator('.wc-range-coverage:visible')), /50\s*\/\s*50 minutes with prices/)
  assert.match(await panelText(headline.locator('.wc-endpoints:visible')), /100\.30\s*[^\d]{1,10}\s*100\.30/)
}

async function assertReferenceRange(page) {
  await assertRangeHeadline(page)
  const text = await panelText(summary(page))
  assert.match(text, /\b101\.40\b/)
  assert.match(text, /\b98\.60\b/)
  assert.match(text, /\b7,?320\b/)
  assert.match(text, /10:15/)
  assert.match(text, /100\.96/)
  assert.match(text, /10:31/)
  assert.match(text, /99\.15/)
  assert.match(text, /No recovery in range/)
  return text
}

async function timeframe(page, minutes, activate = locator => locator.click()) {
  await activate(button(page, minutes + 'm'))
  await page.locator('.wc-chart[data-timeframe-ms="' + minutes * MINUTE + '"]').waitFor()
  await paint(page)
}

// Read only the painted frames on the main canvas. Axis labels supply an
// independent time scale and the range fill proves the overlay used that scale.
async function observePlot(page) {
  return canvas(page).evaluateHandle(el => {
    const context = el.getContext('2d')
    let frame
    for (const key of ['clearRect', 'fillText', 'fillRect', 'arc']) {
      const original = context[key]
      context[key] = function (...args) {
        if (key === 'clearRect') frame = { ticks: [], overlays: [], markers: [] }
        if (key === 'fillText' && frame && /^\d\d:\d\d$/.test(args[0])) {
          frame.ticks.push({ time: args[0], x: args[1], style: this.fillStyle })
        }
        if (key === 'fillRect' && frame && this.fillStyle === '#edf3ff' && args[1] === 0) {
          frame.overlays.push({ left: args[0], right: args[0] + args[2] })
        }
        if (key === 'arc' && frame && args[2] === 4) frame.markers.push(args.slice(0, 2))
        return original.apply(this, args)
      }
    }
    return () => frame
  })
}

const ink = observed => observed.evaluate(get => get())
const axis = frame => frame.ticks.filter(tick => tick.style !== '#fff' && tick.style !== '#ffffff')
function scale(frame, frameMinutes) {
  const ticks = axis(frame)
  assert.ok(ticks.length >= 2, 'Need at least two visible UTC ticks to measure the plot')
  const [first, second] = ticks
  const unit = (second.x - first.x) / (minuteOf(second.time) - minuteOf(first.time))
  assert.ok(unit > 0)
  return label => first.x + (minuteOf(label) - minuteOf(first.time) - frameMinutes / 2) * unit
}

async function enableRange(page, activate) {
  await activate(action(page, 'range'))
  await page.locator('.wc-chart[data-range-mode=true]').waitFor()
  assert.ok(await focusIs(canvas(page)), 'Range should hand focus to the plot')
}

async function showDetails(page, activate = locator => locator.click()) {
  const details = action(page, 'range-details')
  if (await details.getAttribute('aria-expanded') !== 'true') await activate(details)
}

// Use the real pointer or tap to select 09:53 and 10:43 while displaying 15m.
async function measureRange(page, observed, touch) {
  const activate = locator => touch ? locator.tap() : locator.click()
  await timeframe(page, 15, activate)
  await canvas(page).scrollIntoViewIfNeeded()
  const x = scale(await ink(observed), 15)
  const box = await canvas(page).boundingBox()
  await enableRange(page, activate)
  await canvas(page).scrollIntoViewIfNeeded()
  for (const ms of [rangeEnd, rangeStart]) {
    const label = clock(ms)
    const position = { x: x(label), y: box.height / 3 }
    if (touch) await canvas(page).tap({ position })
    else {
      const current = await canvas(page).boundingBox()
      await page.mouse.move(current.x + position.x, current.y + position.y)
      await preview(page).filter({ hasText: label + ' UTC' }).waitFor()
      await canvas(page).click({ position })
    }
  }
  await page.locator('.wc-chart[data-range-mode=false]').waitFor()
  await assertBounds(page)
  await paint(page)
  const expected = [x('09:53'), x('10:43')]
  const rounded = pair => pair.map(Math.round)
  const { overlays } = await ink(observed)
  assert.equal(overlays.length, 1)
  const actual = [overlays[0].left, overlays[0].right]
  for (const [i, value] of actual.entries()) {
    assert.ok(Math.abs(value - expected[i]) <= 1, 'Wrong partial 15m overlay bounds ' + JSON.stringify({ expected, actual }))
  }
  return rounded(actual)
}

async function stepTo(page, label) {
  const match = [...(await preview(page).innerText()).matchAll(/(\d\d:\d\d)\s*UTC/g)].at(-1)
  assert.ok(match, 'Range mode needs a visible snap preview')
  const delta = minuteOf(label) - minuteOf(match[1])
  const key = delta < 0 ? 'ArrowLeft' : 'ArrowRight'
  for (let i = 0; i < Math.abs(delta); i++) await page.keyboard.press(key)
  await preview(page).filter({ hasText: label + ' UTC' }).waitFor()
}

export async function rangeFeatures(page, name) {
  const touch = name === 'featuresTouch'
  const activate = locator => touch ? locator.tap() : locator.click()
  const api = await fixture(page, 'range')
  await answer(page, 'upper')
  const observed = await observePlot(page)
  const overlay = await measureRange(page, observed, touch)
  const details = action(page, 'range-details')
  const jumps = ['locate-peak', 'locate-trough', 'locate-recovery'].map(name => action(page, name))
  assert.equal(await details.getAttribute('aria-expanded'), 'false')
  await assertRangeHeadline(page)
  for (const jump of jumps) await jump.waitFor({ state: 'hidden' })
  await assertLayout(page)
  await showDetails(page, touch ? activate : locator => locator.press('Enter'))
  assert.equal(await details.getAttribute('aria-expanded'), 'true')
  for (const jump of jumps) await jump.waitFor()
  const baseline = await assertReferenceRange(page)
  await assertLayout(page)
  if (!touch) {
    // On coarse bars, arrow keys must hit minute boundaries inside the same
    // candle. Cancel a draft and make a second measurement by keyboard.
    await enableRange(page, locator => locator.press('Space'))
    await stepTo(page, '09:54')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Escape')
    await page.locator('.wc-chart[data-range-mode=false]').waitFor()
    assert.ok(await focusIs(canvas(page)))
    await assertBounds(page)
    await enableRange(page, locator => locator.press('Enter'))
    await stepTo(page, '09:53')
    await page.keyboard.press('Enter')
    await stepTo(page, '10:43')
    await page.keyboard.press('Enter')
    await assertBounds(page)
  }

  await timeframe(page, 1, activate)
  await api.evaluate((driver, ms) => driver.inspect(ms), TIE)
  await answer(page, 'unknown')
  assert.match(await panelText(page.locator('.wc-reason')), /same second/i)
  await api.evaluate((driver, ms) => driver.inspect(ms), FOCUS)
  await answer(page, 'upper')
  await activate(button(page, 'Pin'))
  await pin(page)
  const beforeCollapse = await read(api)
  await activate(details)
  assert.equal(await details.getAttribute('aria-expanded'), 'false')
  for (const jump of jumps) await jump.waitFor({ state: 'hidden' })
  await assertRangeHeadline(page)
  await pin(page)
  stable(beforeCollapse, await read(api))
  await showDetails(page, activate)
  await pin(page)
  stable(beforeCollapse, await read(api))
  for (const minutes of [5, 15, 1]) {
    await timeframe(page, minutes, activate)
    await pin(page)
    await assertBounds(page)
    assert.deepEqual(await reading(page), expectedBar)
  }
  await canvas(page).focus()
  if (touch) await page.setViewportSize({ width: 390, height: 844 })
  else await page.setViewportSize({ width: 1140, height: 780 })
  await paint(page)
  await assertLayout(page)
  await assertBounds(page)
  await pin(page)
  assert.ok(await focusIs(canvas(page)), 'Resize moved focus away from the chart')
  if (touch) await page.setViewportSize({ width: 320, height: 800 })
  else await page.setViewportSize({ width: 1366, height: 768 })
  await paint(page)

  const stripAxes = async () => (await fixtureInk(api)).strip.labels.filter(({ text }) => !/^[12?] /.test(text))
  const originalAxes = await stripAxes()
  await api.evaluate(driver => driver.revise())
  await assertVersion(page, false)
  assert.deepEqual(await stripAxes(), originalAxes)
  const latest = page.locator('.wc-latest')
  assert.match(await panelText(latest), /Received via stream/)
  assert.match(await panelText(latest), /10:42:06.*99\.80.*98\.90/)
  assert.match(await panelText(latest), /unchanged/i)
  await showDetails(page, activate)
  assert.equal(await assertReferenceRange(page), baseline)
  await activate(button(page, 'As seen'))
  await assertVersion(page, true)
  assert.deepEqual(await stripAxes(), originalAxes)
  await activate(button(page, 'Now'))
  await assertVersion(page, false)
  const { main, strip } = await fixtureInk(api)
  const markerX = await marker(page, 'correction', 60)
  const lowerDotX = strip.dots[1][0]
  assert.ok(Math.abs(markerX - lowerDotX) <= 1, 'Corrected second does not align with the lower hit: ' + markerX + ' vs ' + lowerDotX)
  labelsFit(main, (await canvas(page).boundingBox()).width)
  labelsFit(strip, (await page.locator('.wc-strip').boundingBox()).width)
  await assertLayout(page)
  await screenshot(page, name)

  await activate(button(page, 'Release candle'))
  await page.locator('.wc-chart[data-pinned=false]').waitFor()
  await assertBounds(page)
  await activate(action(page, 'locate-peak'))
  await page.locator('.wc-chart[data-following=false]').waitFor()
  assert.ok(await focusIs(canvas(page)))
  await api.evaluate((driver, ms) => driver.inspect(ms), FOCUS)
  await activate(button(page, 'Pin'))
  await pin(page)
  await activate(button(page, 'Clear range'))
  await page.locator('.wc-chart[data-range=false]').waitFor()
  await pin(page)
  const breakout = await breakoutFeatures(page, name, touch)
  const magnifier = await magnifierFeatures(page, name, touch)
  const entryTiming = await entryTimingFeatures(page, name, touch)
  return { measuredBy: touch ? 'touch' : 'mouse and keyboard', overlayCssPx: overlay, afterResize: true,
    utcWindow: '09:53–10:43', beforeAndAfter: baseline, candle: expectedBar, markerX, lowerDotX, sharedAxes: true,
    breakout, magnifier, entryTiming }
}

export async function rangeRecovery(page, name) {
  const api = await fixture(page, 'range')
  const observed = await observePlot(page)
  await measureRange(page, observed, false)
  await showDetails(page)
  const baseline = await assertReferenceRange(page)
  await timeframe(page, 1)
  await api.evaluate((driver, ms) => driver.inspect(ms), FOCUS)
  await button(page, 'Pin').click()
  await pin(page)
  await canvas(page).press('PageUp')
  await page.locator('.wc-chart[data-following=false]').waitFor()
  const before = await read(api)
  const ticks = async () => axis(await ink(observed))
  const panned = await ticks()
  assert.ok(panned.length >= 2)
  stable(before, await api.evaluate(driver => driver.disconnect()))
  await page.locator('.wc-chart[data-status=stale]').waitFor()
  await api.evaluate(driver => driver.reviseOffline())
  await answer(page, 'upper')
  assert.deepEqual(await ticks(), panned)
  assert.equal(await assertReferenceRange(page), baseline)

  const rejected = await api.evaluate(driver => driver.recover(10))
  assert.equal(rejected.accepted, false)
  assert.equal(rejected.slots, 10)
  assert.equal(rejected.resyncs, 2, 'Disconnect and rejected history each request recovery')
  stable(before, rejected.metrics)
  await page.locator('.wc-chart[data-status=stale]').waitFor()
  await pin(page)
  await answer(page, 'upper')
  assert.equal(await panelText(page.locator('.wc-latest')), '')
  assert.equal(await assertReferenceRange(page), baseline)
  assert.deepEqual(await ticks(), panned)
  assert.ok(await focusIs(canvas(page)))

  const box = await canvas(page).boundingBox()
  await page.mouse.move(box.x + 401, box.y + 120)
  await page.mouse.down()
  await page.mouse.move(box.x + 285, box.y + 120, { steps: 3 })
  await page.locator('.wc-main.wc-dragging').waitFor()
  const dragging = await read(api)
  const held = await ticks()
  assert.notDeepEqual(held, panned)

  const restored = await api.evaluate(driver => driver.recover())
  assert.equal(restored.accepted, true)
  assert.ok(restored.slots > 120)
  assert.equal(restored.resyncs, rejected.resyncs)
  stable(dragging, restored.metrics)
  await page.locator('.wc-chart[data-status=live]').waitFor()
  await assertVersion(page, false)
  const change = await panelText(page.locator('.wc-latest'))
  assert.match(change, /First seen during recovery/)
  assert.match(change, /10:42:06.*99\.80.*98\.90/)
  assert.match(change, /unchanged/i)
  assert.equal(await assertReferenceRange(page), baseline)
  assert.deepEqual(await ticks(), held)
  assert.ok(await focusIs(canvas(page)))

  const advanced = await api.evaluate(driver => driver.advance(1))
  assert.equal(advanced.frontierMs, restored.metrics.frontierMs + SECOND)
  stable(dragging, advanced)
  assert.equal(await panelText(page.locator('.wc-latest')), change)
  assert.deepEqual(await ticks(), held)
  await page.mouse.up()
  await action(page, 'seen').press('Enter')
  await assertVersion(page, true)
  await action(page, 'now').press('Space')
  await assertVersion(page, false)
  await assertLayout(page)
  await page.screenshot({ path: 'test-results/browser/' + name + '.png', fullPage: true })
  return { rejectedSlots: rejected.slots, restoredSlots: restored.slots, change,
    nextTickPreservedSelectionDuringDrag: true, viewport: held.map(t => t.time) }
}

export async function rangeGaps(page) {
  const api = await fixture(page, 'flat')
  const plot = canvas(page)
  const start = FOCUS - 5 * MINUTE
  const end = FOCUS + MINUTE
  await enableRange(page, locator => locator.press('Space'))
  await stepTo(page, clock(start))
  await page.keyboard.press('Enter')
  await stepTo(page, clock(end))
  await page.keyboard.press('Enter')
  await assertBounds(page, start, end)
  await showDetails(page)
  const initial = await panelText(summary(page))
  assert.match(initial, /4\s*\/\s*6 minutes with prices/)
  assert.match(initial, /\b0\.00%/)
  const gaps = action(page, 'locate-gap')
  assert.equal(await gaps.count(), 2)
  for (const [index, time, description] of [[0, '10:38', /missing|unavailable/i], [1, '10:40', /verified empty|no trades/i]]) {
    await gaps.nth(index).click()
    await paint(page)
    assert.ok(await focusIs(plot))
    assert.equal(await page.locator('.wc-time').innerText(), time + ' UTC')
    assert.deepEqual(await reading(page), ['–', '–', '–', '–', '–'])
    assert.match(await panelText(page.locator('.wc-candle-info')), description)
    await assertBounds(page, start, end)
  }
  const before = await read(api)
  await plot.press('=')
  const zoomed = await read(api)
  assert.ok(zoomed.spanMs < before.spanMs)
  await assertBounds(page, start, end)
  const unchanged = await api.evaluate(driver => driver.advance(10))
  stable(zoomed, unchanged)
  assert.ok(await focusIs(plot))
  await api.evaluate(driver => driver.expire())
  await page.locator('.wc-chart[data-range=false]').waitFor()
  assert.match(await panelText(page.locator('.wc-range-notice')), /expired/i)
  assert.ok(await focusIs(plot))
  return { missing: '10:38 UTC', verifiedEmpty: '10:40 UTC', zoomAndUpdatesPreservedRange: true,
    rangeExpiryAnnounced: true, focusPreserved: true }
}

export async function rangeCorrection(page) {
  const api = await fixture(page, 'drawdown')
  const start = FOCUS - 4 * MINUTE
  const end = FOCUS + MINUTE
  await enableRange(page, locator => locator.press('Space'))
  await stepTo(page, clock(start))
  await page.keyboard.press('Enter')
  await stepTo(page, clock(end))
  await page.keyboard.press('Enter')
  await assertBounds(page, start, end)
  await showDetails(page)
  const drawdown = summary(page).locator('.wc-drawdown')
  const recovery = action(page, 'locate-recovery')
  const latest = page.locator('.wc-latest')
  const baselineRecovery = await panelText(recovery)
  assert.equal(await panelText(drawdown), '−25.00%')
  assert.equal(baselineRecovery, 'Peak to recovery · 3m at 10:43')
  await recovery.click()
  await paint(page)
  assert.ok(await focusIs(canvas(page)))
  assert.equal(await page.locator('.wc-time').innerText(), '10:42 UTC')

  // Correct the earlier trough while a different candle is selected. Locate
  // the trough afterwards to find a change that predates the pin baseline.
  await api.evaluate(driver => driver.correctTrough(96))
  assert.equal(await panelText(drawdown), '−20.00%')
  assert.equal(await panelText(recovery), baselineRecovery)
  await action(page, 'locate-trough').click()
  await paint(page)
  assert.equal(await page.locator('.wc-time').innerText(), '10:40 UTC')
  assert.match(await panelText(latest), /10:40:59 UTC.*Close 90\.00 → 96\.00.*Received via stream/)
  await canvas(page).press('Enter')
  await button(page, 'Pin').click()
  await page.locator('.wc-chart[data-pinned=true]').waitFor()
  assert.match(await panelText(latest), /Before pinning/)
  assert.match(await panelText(page.locator('.wc-changes-summary')), /No changes since pinning/)

  await api.evaluate(driver => driver.correctTrough(98))
  assert.equal(await panelText(drawdown), '−18.33%')
  assert.equal(await panelText(recovery), baselineRecovery)
  assert.match(await panelText(latest), /Close 96\.00 → 98\.00.*Received via stream/)
  assert.doesNotMatch(await panelText(latest), /Before pinning/)
  assert.equal(await panelText(page.locator('.wc-change')), '10:40:59 Close 96.00 → 98.00')
  await assertBounds(page, start, end)

  // A located marker must follow the range's revised high without recentering
  // the viewport. Clearing the range must remove the guide on the next draw.
  await button(page, 'Release candle').click()
  await showDetails(page)
  const observed = await observePlot(page)
  const high = action(page, 'locate-high')
  await high.click()
  const located = await read(api)
  assert.match(await panelText(high), /10:39.*125\.00/)
  const first = (await ink(observed)).markers
  assert.equal(first.length, 1)
  const corrected = await api.evaluate(driver => driver.correctRangeHigh())
  stable(located, corrected)
  assert.match(await panelText(high), /10:42.*124\.00/)
  const next = (await ink(observed)).markers
  assert.equal(next.length, 1)
  const moved = next[0][0] - first[0][0]
  const expectedMove = 3 * MINUTE * located.plotWidth / located.spanMs
  assert.ok(Math.abs(moved - expectedMove) <= 1,
    'Corrected high marker moved ' + moved.toFixed(2) + ' CSS px, expected ' + expectedMove.toFixed(2))
  await button(page, 'Clear range').click()
  await paint(page)
  await page.locator('.wc-chart[data-range=false]').waitFor()
  assert.deepEqual((await ink(observed)).markers, [])
  return { drawdowns: ['−25.00%', '−20.00%', '−18.33%'], recovery: baselineRecovery,
    postPinDifference: '96.00 → 98.00', highMarkerMovedCssPx: Number(moved.toFixed(2)), guideRemovedOnClear: true }
}
