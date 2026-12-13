// npm run test:browser runs every scenario and records evidence. Pass scenario
// names to run just those checks without replacing the full report.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { arch, cpus, platform, release, totalmem } from 'node:os'
import { chromium } from 'playwright'
import { startServer } from '../../server/server.mjs'
import { lifecycle } from './lifecycle.mjs'
import { rangeCorrection, rangeGaps, rangeRecovery, replayFeatures } from './features.mjs'
import { demo, reconnect } from './demo.mjs'
import { touch, dense } from './mobile.mjs'
import { mouse, keyboard, flat, iframe } from './interactions.mjs'

const phone = { isMobile: true, hasTouch: true, deviceScaleFactor: 3, viewport: { width: 390, height: 844 } }
const narrow = { ...phone, deviceScaleFactor: 2, viewport: { width: 320, height: 800 } }
const desktop = { deviceScaleFactor: 1, viewport: { width: 1280, height: 900 } }
const featuresDesktop = { ...desktop, viewport: { width: 1366, height: 768 } }
const scenarios = {
  mouse: [mouse], keyboard: [keyboard], iframe: [iframe], flat: [flat, narrow],
  demoMouse: [demo, desktop, '/demo/'], demoTouch: [demo, narrow, '/demo/'], reconnect: [reconnect, desktop, '/demo/'],
  touch: [touch, phone], adjacent: [dense, narrow], gap: [dense, narrow], correction: [dense, narrow],
  lifecycle: [lifecycle],
  featuresMouse: [replayFeatures, featuresDesktop, '/demo/'],
  featuresTouch: [replayFeatures, narrow, '/demo/'],
  featuresRecovery: [rangeRecovery, featuresDesktop, '/demo/'],
  featuresGaps: [rangeGaps, narrow],
  featuresCorrection: [rangeCorrection, featuresDesktop],
}

async function fingerprint() {
  const hash = createHash('sha256')
  for (const dir of ['dist', 'demo', 'fixtures', 'server', 'tests/acceptance']) {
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

async function run(name, [test, options = desktop, path = '/tests/acceptance/fixture.html']) {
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
  const snapshots = []
  let events = 0, socket
  if (path === '/demo/') {
    page.on('websocket', ws => {
      socket = ws
      ws.on('framereceived', ({ payload }) => {
        const { type, data } = JSON.parse(payload)
        if (type === 'snapshot') snapshots.push(data.slots.length)
        if (type === 'event') events++
      })
    })
    // Compare against properties present before modules run. DOM named
    // properties are excluded. No data values leave the page.
    await page.addInitScript(() => {
      const baseline = new Set(Object.getOwnPropertyNames(window))
      Object.defineProperty(window, 'addedGlobals', {
        value: () => Object.getOwnPropertyNames(window).filter(name => !baseline.has(name) &&
          name !== 'addedGlobals' && !name.startsWith('__playwright') && !(window[name] instanceof Element)),
      })
    })
  }
  try {
    const response = await page.goto(server.origin + path)
    const csp = response.headers()['content-security-policy']
    assert.match(csp, /script-src 'self';/)
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/)
    const nextUpdate = () => socket.waitForEvent('framereceived', {
      predicate: ({ payload }) => JSON.parse(payload).type === 'event',
    })
    record.observed = await test(page, name, snapshots, nextUpdate)
    if (path === '/demo/') {
      const audit = await page.evaluate(() => ({
        addedGlobals: window.addedGlobals(),
        rawMarkup: /startMs|closedBeforeMs|["']slots["']|api[_-]?key|password|bearer\s/i.test(
          document.querySelector('.wc-primary').outerHTML),
      }))
      assert.deepEqual(audit, { addedGlobals: [], rawMarkup: false })
      Object.assign(record, { audit, snapshotSlotCounts: snapshots, eventFrames: events })
    }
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
  await mkdir('evidence/features/browser', { recursive: true })
  for (const key of selection.length ? selection : Object.keys(scenarios)) await run(key, scenarios[key])
  report.finishedAt = new Date().toISOString()
  report.pass = Object.values(report.cases).every(s => s.pass)
  if (!selection.length) {
    assert.equal(await fingerprint(), report.build, 'Build changed during browser checks')
    await writeFile('evidence/features/browser.json', JSON.stringify(report, null, 2) + '\n')
  }
} finally {
  await browser.close()
  await server.close()
}
