// npm run bench [-- --smoke] [-- --resume]
// A completed result is never repeated by --resume, including a missed budget.
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { arch, cpus, platform, release, totalmem } from 'node:os'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright'
import { FOCUS, MINUTE } from '../fixtures/minutes.mjs'
import { installFixtures, installStream } from './harness.mjs'
import { startServer } from '../../server/server.mjs'

const { values: { smoke, resume } } = parseArgs({ options: {
  smoke: { type: 'boolean', default: false }, resume: { type: 'boolean', default: false },
} })
const profile = smoke
  ? { warmupMs: 1200, runMs: 3200, repeats: 1, liveMs: 2200, idleMs: 400 }
  : { warmupMs: 10000, runMs: 60000, repeats: 3, liveMs: 60000, idleMs: 1000 }
const viewport = { width: 1440, height: 900 }
const reportPath = 'test-results/bench' + (smoke ? '-smoke' : '') + '.json'
const groups = smoke ? [[1, 1], [2, 15]] : [1, 2].flatMap(n => [1, 5, 15].map(tf => [n, tf]))

async function fingerprint() {
  const hash = createHash('sha256')
  const inputs = ['tests/fixtures/minutes.mjs', 'tests/fixtures/history.mjs', 'tests/acceptance/harness.mjs', 'demo/reference-feed.js',
    'tests/acceptance/bench.html', 'tests/acceptance/bench.css',
    'tests/acceptance/bench-page.js', 'tests/acceptance/bench.mjs']
  for (const root of ['dist', 'server']) {
    const files = await readdir(root, { recursive: true })
    for (const file of files.sort()) if (/\.(m?js|css)$/.test(file)) inputs.push(root + '/' + file)
  }
  for (const file of inputs) hash.update(file).update(await readFile(file))
  return hash.digest('hex')
}

const build = await fingerprint()
const browser = await chromium.launch({ headless: true })
const server = await startServer({ port: 0 })
const environment = {
  os: platform() + ' ' + release(), arch: arch(), cpu: cpus()[0].model,
  logicalCpus: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30),
  browser: 'Headless Chromium ' + browser.version(), node: process.version, viewport, deviceScaleFactor: 1,
}

async function save(report) {
  const temp = reportPath + '.tmp'
  await writeFile(temp, JSON.stringify(report, null, 2) + '\n')
  await rename(temp, reportPath)
}

async function measure(group, report) {
  const id = group.symbols + ' chart(s), ' + group.minutes + 'm'
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 })
  let fault
  page.on('pageerror', error => { fault = error })
  try {
    await installFixtures(page)
    await installStream(page, FOCUS + MINUTE - 86_400_000)
    await page.goto(server.origin + '/tests/acceptance/bench.html')
    const bench = await page.evaluateHandle(async options => {
      const { prepare } = await import('./bench-page.js')
      return prepare(options)
    }, { symbols: group.symbols, timeframeMs: group.minutes * MINUTE })
    console.log(id, 'warming up')
    await bench.evaluate((api, ms) => api.navigation(ms, true), profile.warmupMs)
    while (group.runs.length < profile.repeats) {
      const result = await bench.evaluate((api, ms) => api.navigation(ms), profile.runMs)
      if (fault) throw fault
      result.pass = result.frameMs.p95 < 20 && result.charts.every(
        c => c.drawMs.p95 < 12 && c.events >= Math.floor(profile.runMs / 1000) - 1)
      group.runs.push(result)
      await save(report)
      console.log(id, 'run', group.runs.length, 'p95 frame', result.frameMs.p95,
        'ms, draws', result.charts.map(c => c.drawMs.p95).join('/'), 'ms')
    }
    if (!group.live) {
      const result = await bench.evaluate((api, ms) => api.live(ms), profile.liveMs)
      if (fault) throw fault
      result.pass = result.charts.every(c => c.latencyMs.p95 < 100 &&
        c.events >= Math.floor(profile.liveMs / 1000) - 1 && c.latencyMs.count === c.events)
      group.live = result
      await save(report)
      console.log(id, 'p95 receive to draw', result.charts.map(c => c.latencyMs.p95).join('/'), 'ms')
    }
    group.idleDraws = await bench.evaluate((api, ms) => api.idle(ms), profile.idleMs)
    await bench.evaluate(api => api.close())
    if (fault) throw fault
    group.pass = group.runs.every(r => r.pass) && group.live.pass && group.idleDraws.every(n => n === 0)
    await save(report)
  } finally {
    await page.close()
  }
}

try {
  await mkdir('test-results', { recursive: true })
  const report = resume ? JSON.parse(await readFile(reportPath, 'utf8')) : {
    startedAt: new Date().toISOString(), build, smoke, profile, environment,
    workload: '86,400 closed slots per chart over a Playwright test WebSocket, one update/s per symbol. '
      + 'Each chart keeps 09:53–10:43 UTC pinned. New arrivals are outside that closed 50-minute range. '
      + 'Synthetic pointer drags and wheel zoom alternate every two seconds on all canvases. '
      + 'Nearest-rank p95 of consecutive RAF intervals, onDraw monotonic durations and time from '
      + 'feed event callback entry to the first following draw containing the new frontier. '
      + 'Idle counts measured after disconnecting transport and allowing 300 ms to settle.',
    groups: groups.map(([symbols, minutes]) => ({ symbols, minutes, runs: [] })),
  }
  if (report.build !== build || JSON.stringify(report.environment) !== JSON.stringify(environment)) {
    throw new Error('Build or environment changed. Start a fresh benchmark without --resume.')
  }
  await save(report)
  for (const group of report.groups) {
    if (group.pass !== undefined) continue
    if (await fingerprint() !== build) throw new Error('Build changed while the benchmark was running')
    await measure(group, report)
  }
  report.finishedAt = new Date().toISOString()
  report.pass = report.groups.every(g => g.pass)
  await save(report)
  console.log(report.pass ? 'Within budgets' : 'Missed one or more budgets', reportPath)
  if (!report.pass) process.exitCode = 1
} finally {
  await browser.close()
  await server.close()
}
