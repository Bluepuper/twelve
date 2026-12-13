// Run after the build with node --test tests/replay/browser-expiry.mjs.
import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { FOCUS, SECOND, TIE } from '../../fixtures/minutes.mjs'
import { createReplay } from '../../server/replay.mjs'
import { startServer } from '../../server/server.mjs'

async function setup(t) {
  const server = await startServer({ port: 0, tickMs: 20_000, idleMs: 1000 })
  const browser = await chromium.launch()
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(4000)
  t.after(async () => {
    await browser.close()
    await server.close()
    assert.deepEqual(errors, [])
  })
  return { page, origin: server.origin }
}

test('an expired offline correction leaves both selections stale until explicit reset', async t => {
  const { page, origin } = await setup(t)
  await page.goto(origin)
  await page.locator('#measure-example').click()
  await page.locator('[data-action=pin]').click()
  await page.locator('[data-pinned=true][data-range=true]').waitFor()
  const range = page.locator('.wc-range-summary')
  assert.match(await range.innerText(), /09:53.*10:43/s)
  await page.locator('#disconnect').click()
  await page.locator('#revise').click()
  await page.locator('#notice').filter({ hasText: 'Revised offline' }).waitFor()
  await delay(1200)
  await page.locator('#reconnect').click()
  await page.locator('#notice').filter({ hasText: 'session expired' }).waitFor()
  await page.locator('[data-pinned=true][data-range=true][data-status=stale]').waitFor()
  assert.match(await range.innerText(), /09:53.*10:43/s)
  assert.equal(await page.locator('.wc-answer').textContent(), 'Upper first')
  assert.equal(await page.locator('#connection').textContent(), 'Expired')
  assert.ok(await page.locator('#retry').isHidden())
  assert.ok(await page.locator('#revise').isDisabled())
  await page.locator('#reset').click()
  await page.locator('[data-pinned=false][data-range=false][data-status=live]').waitFor()
  assert.ok(await page.locator('#revise').isEnabled())
  await page.locator('[data-action=pin]').click()
  await page.locator('#disconnect').click()
  await page.locator('#revise').click()
  await page.locator('#reconnect').click()
  await page.locator('#notice').filter({ hasText: 'Full history restored' }).waitFor()
  await page.locator('.wc-answer').filter({ hasText: 'Lower first' }).waitFor()
})

test('switching source explains which selections were cleared and keeps keyboard focus', async t => {
  const { page, origin } = await setup(t)
  await page.goto(origin + '/demo/#replay')
  await page.locator('#measure-example').click()
  await page.locator('[data-action=pin]').click()
  await page.locator('[data-pinned=true][data-range=true]').waitFor()
  await page.locator('#replay').press('Enter')
  await page.locator('[data-pinned=true][data-range=true]').waitFor()
  // This server runs without credentials. Switching to setup cannot open a provider connection.
  await page.locator('#twelve').press('Enter')
  await page.locator('#setup').waitFor()
  assert.equal(await page.locator('.wc-chart').count(), 0)
  assert.match(await page.locator('#pin-change').innerText(), /cleared your range and candle pin/)
  assert.equal(await page.evaluate(() => document.activeElement.id), 'twelve')
  await page.locator('#dismiss').press('Enter')
  assert.equal(await page.evaluate(() => document.activeElement.id), 'twelve')
  await page.locator('#replay').press('Enter')
  await page.locator('[data-range=false][data-pinned=false][data-status=live]').waitFor()
})

test('example UTC shortcuts retire as each minute leaves retention', async t => {
  const { page, origin } = await setup(t)
  const replay = createReplay({ fromMs: TIE })
  let peer
  // Simulate a large provider frontier jump without a day of elapsed wall time.
  await page.routeWebSocket(/\/feed\//, ws => {
    peer = ws
    ws.send(JSON.stringify({ type: 'snapshot', data: replay.snapshot() }))
  })
  await page.goto(origin)
  await page.locator('[data-status=live]').waitFor()
  assert.ok(await page.locator('#measure-example').isDisabled())
  for (const start of [TIE, FOCUS]) {
    const data = replay.advance()
    data.closedBeforeMs = start + 86_400_000 + SECOND
    data.slot.startMs = data.closedBeforeMs - SECOND
    peer.send(JSON.stringify({ type: 'event', data }))
    const id = start === TIE ? '#minute-41' : '#minute-42'
    await page.locator(id + ':disabled').waitFor()
    assert.equal(await page.locator('#revise').isDisabled(), start === FOCUS)
    if (start === TIE) assert.ok(await page.locator('#minute-42').isEnabled())
  }
  assert.match(await page.locator('#notice').textContent(), /expired/)
})
