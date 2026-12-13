// node tests/walkthrough.mjs [--video] after npm run build.
import assert from 'node:assert/strict'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium } from 'playwright'
import { startServer } from '../server/server.mjs'
import { assertBounds, assertReplayRange, timeframe } from './acceptance/features.mjs'
import { action, answer, assertVersion, button, expectedBar, pin, reading } from './acceptance/interactions.mjs'

const viewport = { width: 1366, height: 768 }
const directory = 'evidence/features'
const recordFirst = process.argv.includes('--video')
const server = await startServer({ port: 0 })
let browser

async function walk(page, run) {
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const pauseUntil = ms => wait(Math.max(0, ms - elapsed()))
  const stages = []
  const budgetMs = 60_000
  const activate = locator => run === 1 ? locator.click() : locator.press('Enter')
  function mark(stage, observed) {
    const endMs = elapsed()
    stages.push({ stage, elapsedMs: endMs - (stages.at(-1)?.endMs ?? 0), endMs, ...observed })
  }

  await activate(button(page, 'Reset replay'))
  await page.locator('#connection[data-state=live]').waitFor()
  await activate(page.locator('#measure-example'))
  await assertBounds(page)
  await activate(action(page, 'range-details'))
  const originalRange = await assertReplayRange(page)
  await pauseUntil(14_900)
  mark('Measure 09:53–10:43 UTC', { summary: originalRange })

  await activate(action(page, 'locate-peak'))
  await page.locator('.wc-chart[data-following=false]').waitFor()
  await pauseUntil(19_000)
  await activate(action(page, 'locate-trough'))
  await pauseUntil(23_000)
  await timeframe(page, 15, activate)
  assert.equal(await assertReplayRange(page), originalRange)
  await pauseUntil(29_900)
  mark('Locate drawdown and switch to 15m', { peakUtc: '10:15', troughUtc: '10:31',
    drawdown: '-1.79%', recovery: 'No recovery in range', boundsUnchanged: true })

  await timeframe(page, 1, activate)
  await activate(button(page, '10:42'))
  await answer(page, 'upper')
  await activate(button(page, 'Pin'))
  await pin(page)
  const before = await reading(page)
  assert.deepEqual(before, expectedBar)
  assert.equal(await page.locator('.wc-first-time').textContent(), '10:42:12 UTC')
  await pauseUntil(39_500)
  await activate(button(page, 'Revise 10:42:06'))
  await assertVersion(page, false)
  const change = (await page.locator('.wc-latest').innerText()).replace(/\s+/g, ' ')
  assert.match(change, /Received via stream/)
  assert.match(change, /10:42:06.*99\.80.*98\.90/)
  assert.match(change, /unchanged/i)
  assert.equal(await assertReplayRange(page), originalRange)
  await pauseUntil(44_900)
  mark('Pin 10:42 and revise one second', { before: 'Upper first at 10:42:12 UTC', change, ohlcv: before,
    rangeUnchanged: true })

  await activate(button(page, 'As seen'))
  await assertVersion(page, true)
  await pauseUntil(51_000)
  await activate(button(page, 'Now'))
  await assertVersion(page, false)
  assert.equal(await assertReplayRange(page), originalRange)
  await pauseUntil(57_900)
  mark('Compare As seen and Now', { asSeen: 'Upper first at 10:42:12 UTC',
    now: 'Lower first at 10:42:06 UTC', ohlcvUnchanged: true, rangeUnchanged: true })
  const elapsedMs = stages.at(-1).endMs
  return { run, elapsedMs, pass: elapsedMs < budgetMs, stages }
}

try {
  browser = await chromium.launch()
  const report = {
    startedAt: new Date().toISOString(), browser: 'Headless Chromium ' + browser.version(), viewport, dpr: 1,
    method: 'Synthetic WebSocket replay with silent pauses for narration. Mouse activation first, keyboard activation second.',
    budgetMs: 60_000, runs: [],
  }
  await mkdir(directory, { recursive: true })
  for (const run of [1, 2]) {
    const page = await browser.newPage({
      viewport, deviceScaleFactor: 1,
      recordVideo: recordFirst && run === 1 ? { dir: directory, size: viewport } : undefined,
    })
    const video = page.video()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(5000)
    let result
    try {
      await page.goto(server.origin + '/demo/')
      await page.locator('#connection[data-state=live]').waitFor()
      result = await walk(page, run)
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
      if (!result) await video?.delete()
    }
    if (video) {
      report.video = directory + '/walkthrough.webm'
      await rename(await video.path(), report.video)
    }
    report.runs.push(result)
    report.pass = report.runs.length === 2 && report.runs.every(r => r.pass)
    await writeFile(directory + '/walkthrough.json', JSON.stringify(report, null, 2) + '\n')
    console.log('Walkthrough', run, result.elapsedMs, 'ms', result.pass ? 'PASS' : 'FAIL')
  }
  assert.ok(report.pass, 'A walkthrough exceeded 60 seconds')
} finally {
  await browser?.close()
  await server.close()
}
