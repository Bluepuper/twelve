// npm run test:browser runs every scenario and records evidence. Pass scenario
// names to run just those checks without replacing the full report.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { arch, cpus, platform, release, totalmem } from 'node:os'
import { chromium } from 'playwright'
import { startServer } from '../../server/server.mjs'
import { lifecycle } from './lifecycle.mjs'
import { rangeCorrection, rangeFeatures, rangeGaps, rangeRecovery } from './features.mjs'
import { installFixtures, installStream } from './harness.mjs'
import { touch, dense } from './mobile.mjs'
import { mouse, keyboard, flat, iframe } from './interactions.mjs'

const phone = { isMobile: true, hasTouch: true, deviceScaleFactor: 3, viewport: { width: 390, height: 844 } }
const narrow = { ...phone, deviceScaleFactor: 2, viewport: { width: 320, height: 800 } }
const desktop = { deviceScaleFactor: 1, viewport: { width: 1280, height: 900 } }
const featuresDesktop = { ...desktop, viewport: { width: 1366, height: 768 } }
const scenarios = {
  mouse: [mouse], keyboard: [keyboard], iframe: [iframe], flat: [flat, narrow],
  touch: [touch, phone], adjacent: [dense, narrow], gap: [dense, narrow], correction: [dense, narrow],
  lifecycle: [lifecycle],
  featuresMouse: [rangeFeatures, featuresDesktop],
  featuresTouch: [rangeFeatures, narrow],
  featuresRecovery: [rangeRecovery, featuresDesktop],
  featuresGaps: [rangeGaps, narrow],
  featuresCorrection: [rangeCorrection, featuresDesktop],
}

async function fingerprint() {
  const hash = createHash('sha256')
  for (const dir of ['dist', 'demo', 'tests/fixtures', 'server', 'tests/acceptance']) {
    for (const file of (await readdir(dir, { recursive: true })).sort()) {
      if (!/\.(m?js|css|html)$/.test(file) || file.startsWith('bench')) continue
      const path = dir + '/' + file
      hash.update(path).update(await readFile(path))
    }
  }
  return hash.digest('hex')
}

const selection = process.argv.slice(2)
for (const key of selection) assert(Object.hasOwn(scenarios, key), 'Unknown scenario ' + key)
const browser = await chromium.launch()
const server = await startServer({ port: 0 })
const report = {
  startedAt: new Date().toISOString(), build: await fingerprint(),
  environment: { os: platform() + ' ' + release(), arch: arch(), cpu: cpus()[0].model, logicalCpus: cpus().length,
    memoryGiB: Math.round(totalmem() / 2 ** 30), browser: 'Headless Chromium ' + browser.version(), node: process.version },
  limitations: ['Phone input and rotation are emulated. Physical phone checks are unrun.'],
  cases: {},
}

async function run(name, [test, options = desktop]) {
  const path = '/tests/acceptance/fixture.html'
  const record = report.cases[name] = { ...options, path }
  const page = await browser.newPage(options)
  page.setDefaultTimeout(4500)
  const errors = []
  let logs = 0
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', msg => {
    logs++
    if (msg.type() === 'error' || msg.type() === 'warning') errors.push(msg.text().slice(0, 150))
  })
  try {
    await installFixtures(page)
    if (name === 'lifecycle') await installStream(page)
    const response = await page.goto(server.origin + path)
    const csp = response.headers()['content-security-policy']
    assert.match(csp, /script-src 'self';/)
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/)
    record.observed = await test(page, name)
    assert.deepEqual(errors, [])
    assert.equal(logs, 0, 'Unexpected browser console output')
    Object.assign(record, { pass: true, consoleMessages: logs, strictCsp: true })
    console.log('PASS', name)
  } catch (error) {
    Object.assign(record, { pass: false, error: error.message.slice(0, 500), errors })
    console.error('FAIL', name, error, errors)
    process.exitCode = 1
  } finally {
    await page.close()
  }
}

try {
  await mkdir('test-results/browser', { recursive: true })
  for (const key of selection.length ? selection : Object.keys(scenarios)) await run(key, scenarios[key])
  report.finishedAt = new Date().toISOString()
  report.pass = Object.values(report.cases).every(s => s.pass)
  if (!selection.length) {
    assert.equal(await fingerprint(), report.build, 'Build changed during browser checks')
    await writeFile('test-results/browser.json', JSON.stringify(report, null, 2) + '\n')
  }
} finally {
  await browser.close()
  await server.close()
}
