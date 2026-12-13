import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { chromium } from 'playwright'
import { assertReplayRange } from '../acceptance/features.mjs'
import { action, answer, assertLayout, assertVersion, button, pin } from '../acceptance/interactions.mjs'

const { outputDirectory, headers } = JSON.parse(await readFile('vercel.json', 'utf8'))
const siteHeaders = Object.fromEntries(headers[0].headers.map(({ key, value }) => [key, value]))
const assets = new Set(await readdir(outputDirectory, { recursive: true }))
const origin = 'https://replay.test'

for (const [device, options] of Object.entries({
  desktop: { viewport: { width: 1280, height: 900 } },
  phone: { viewport: { width: 320, height: 800 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
})) {
  test('static replay and local-only provider instructions on ' + device, { timeout: 20_000 }, async t => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const page = await browser.newPage(options)
    page.setDefaultTimeout(4500)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => errors.push(message.text()))
    page.on('websocket', socket => errors.push(socket.url()))
    // Serve the actual build with deployment headers, denying all network I/O.
    await page.route('**/*', route => {
      const request = route.request()
      const url = new URL(request.url())
      const file = url.pathname.slice(1) || 'index.html'
      if (url.origin !== origin || request.method() !== 'GET' || !assets.has(file)) {
        errors.push(request.url())
        return route.abort()
      }
      return route.fulfill({ path: outputDirectory + '/' + file, headers: siteHeaders })
    })
    const activate = locator => options.hasTouch ? locator.tap() : locator.click()
    const click = name => activate(button(page, name))
    await page.goto(origin)
    await answer(page, 'upper')
    await assertLayout(page)
    await click('50m range')
    const details = action(page, 'range-details')
    if (await details.getAttribute('aria-expanded') !== 'true') await activate(details)
    const baseline = await assertReplayRange(page)
    await click('Pin')
    await pin(page)
    if (options.hasTouch) {
      await click('Disconnect')
      await page.getByText('Offline', { exact: true }).waitFor()
    }
    await click('Revise 10:42:06')
    if (options.hasTouch) {
      await answer(page, 'upper')
      await click('Reconnect')
      await page.getByText('Partial history rejected. Full history restored.', { exact: true }).waitFor()
      assert.match(await page.locator('.wc-latest').innerText(), /First seen during recovery/)
    }
    await assertVersion(page, false)
    assert.equal(await assertReplayRange(page), baseline)
    await click('As seen')
    await assertVersion(page, true)
    await click('Reset replay')
    await page.locator('.wc-chart[data-pinned=false][data-range=false]').waitFor()
    await answer(page, 'upper')
    await click('Twelve Data')
    await page.getByRole('heading', { name: 'Run Twelve Data locally' }).waitFor()
    assert.equal(await button(page, 'Check connection').count(), 0)
    assert.match(await page.locator('#setup-local a').getAttribute('href'), /#connect-twelve-data$/)
    await assertLayout(page)
    await click('Synthetic replay')
    await answer(page, 'upper')
    assert.deepEqual(errors, [])
  })
}
