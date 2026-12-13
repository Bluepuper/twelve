import assert from 'node:assert/strict'
import { assertLayout, button } from '../acceptance/interactions.mjs'
import { renderedCandles } from './candles.mjs'

export async function inspectEmptyChart(page) {
  const canvas = page.locator('canvas.wc-main')
  await page.locator('canvas.wc-main.wc-waiting').waitFor()
  await page.locator('.wc-toolbar').waitFor()
  await button(page, '1m').waitFor()
  assert.equal(await page.locator('.wc-symbol').innerText(), 'BTC/USD')
  const price = page.locator('#quote-price')
  await price.waitFor()
  assert.equal(await price.innerText(), '—')
  assert.equal(await page.locator('#quote-time').getAttribute('datetime'), null)
  assert.ok(await page.locator('.wc-reading').isHidden())
  assert.deepEqual(await renderedCandles(canvas), [])
  await assertLayout(page)
  return { node: await canvas.elementHandle(), bounds: await canvas.boundingBox() }
}

export async function assertChartUnmoved(page, { node, bounds }) {
  assert.ok(await node.evaluate(el => el === document.querySelector('canvas.wc-main')), 'The chart canvas was replaced')
  assert.deepEqual(await page.locator('canvas.wc-main').boundingBox(), bounds, 'The chart moved or resized')
  await assertLayout(page)
}
