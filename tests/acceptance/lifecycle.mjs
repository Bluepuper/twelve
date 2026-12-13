import assert from 'node:assert/strict'

// Heap snapshots never leave this process. Retain just the post-GC totals,
// VM categories and names of chart, transport or canvas instances.
async function snapshot(cdp) {
  const parts = []
  function collect({ chunk }) { parts.push(chunk) }
  cdp.on('HeapProfiler.addHeapSnapshotChunk', collect)
  try {
    await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false })
  } finally {
    cdp.off('HeapProfiler.addHeapSnapshotChunk', collect)
  }
  const { nodes, strings, snapshot: { meta } } = JSON.parse(parts.join(''))
  const fields = meta.node_fields
  const id = fields.indexOf('id')
  const type = fields.indexOf('type'), name = fields.indexOf('name'), size = fields.indexOf('self_size')
  const instance = /^(ChartState|Data|Gestures|Inspector|Plot|TrackedSocket|TrackedObserver|HTMLCanvasElement|WebSocket)$/
  const bytesByType = {}, instanceIds = {}, nativeSizes = new Map()
  let bytes = 0
  for (let i = 0; i < nodes.length; i += fields.length) {
    const category = meta.node_types[type][nodes[i + type]]
    const label = strings[nodes[i + name]]
    if (category === 'native') nativeSizes.set(label, (nativeSizes.get(label) ?? 0) + nodes[i + size])
    bytes += nodes[i + size]
    bytesByType[category] = (bytesByType[category] ?? 0) + nodes[i + size]
    if ((category === 'object' || category === 'native') &&
      (instance.test(label) || /^Detached (HTML|<canvas)/.test(label))) {
      instanceIds[label] ??= []
      instanceIds[label].push(nodes[i + id])
    }
  }
  for (const ids of Object.values(instanceIds)) ids.sort((a, b) => a - b)
  return { nodes: nodes.length / fields.length, bytes, bytesByType, instanceIds, nativeSizes }
}

export async function lifecycle(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('HeapProfiler.enable')
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 })
  const audit = await page.evaluateHandle(async () => (await import('./audit.js')).startAudit())
  const baseline = await audit.evaluate(a => a.count())
  const report = { warmupCycles: 1, cycles: 100, baseline, checkpoints: [], disposals: 0,
    destroyCalls: 0, lateInputs: 0, lateNotifications: 0 }
  let reference, final
  for (let cycle = 0; cycle <= report.cycles; cycle++) {
    const point = await audit.evaluate(a => a.mount())
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    const { before, immediate, disposals, probes } = await audit.evaluate(a => a.destroy())
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    for (const key of Object.keys(baseline)) {
      assert(before[key] > baseline[key], 'No active ' + key)
      if (key !== 'sockets') assert.equal(immediate[key], baseline[key], key + ' remained after destroy')
    }
    assert.equal(before.frames, 1)
    assert(before.timers >= 2, 'Expected long-press and heartbeat timers')
    if (cycle === 1) report.activeBeforeDestroy = before
    assert.equal(disposals, 1)
    const { after, lateNotifications } = await audit.evaluate(a => a.settled())
    assert.deepEqual(after, baseline, 'Resource mismatch on cycle ' + cycle)
    assert.equal(lateNotifications, 0)
    if (cycle > 0) {
      report.disposals += disposals
      report.destroyCalls += 2
      report.lateInputs += probes
    }
    if (cycle % 20 !== 0) continue
    await cdp.send('HeapProfiler.collectGarbage')
    const { checked, alive } = await audit.evaluate(a => a.retained())
    const dom = await cdp.send('Memory.getDOMCounters')
    const { nativeSizes, ...heap } = await snapshot(cdp)
    if (cycle === 20) reference = nativeSizes
    if (cycle === 100) final = nativeSizes
    report.checkpoints.push({ cycle, weakChecks: checked, weakSurvivors: alive, dom, ...heap })
    console.log('GC', cycle, heap.bytes, 'bytes', dom, 'weak survivors', alive)
  }
  const nativeChange = (a, b) => [...b].map(([name, bytes]) =>
    ({ name: name.split('<')[0], bytes: bytes - (a.get(name) ?? 0) }))
    .filter(entry => entry.bytes > 0).sort((a, b) => b.bytes - a.bytes).slice(0, 5)
  const entries = await page.evaluate(() => {
    const total = performance.getEntriesByType('resource').length
    performance.clearResourceTimings()
    return total
  })
  await cdp.send('HeapProfiler.collectGarbage')
  const after = await snapshot(cdp)
  const first = report.checkpoints[1], last = report.checkpoints.at(-1)
  const change = key => last.bytesByType[key] - first.bytesByType[key]
  report.growth = {
    fromCycle: first.cycle, toCycle: last.cycle, totalBytes: last.bytes - first.bytes,
    codeBytes: change('code'), nativeBytes: change('native'),
    jsObjectArrayClosureBytes: change('object') + change('array') + change('closure'),
    largestNativeIncreases: nativeChange(reference, final),
    afterFinalCheckpoint: { clearedResourceTimings: entries,
      largestNativeDecreases: nativeChange(after.nativeSizes, final) },
    method: 'V8 snapshot self sizes after explicit GC. Compare cycles 20 to 100 after warmup. '
      + 'Track stable object IDs including Chromium socket prototypes and its canvas wrapper cache. '
      + 'Retain resize and destroy callbacks through GC. Probe chart, host callback, range summary, '
      + 'entry timing cell, two canvases, slots, observer and socket by WeakRef. '
      + 'After cycle 100 clear browser resource timings and take one diagnostic snapshot.',
  }
  for (const point of report.checkpoints) {
    assert.equal(point.weakSurvivors, 0)
    // Chromium counts two socket prototypes and an internal Blink canvas
    // wrapper cache as objects. Compare their stable snapshot identities.
    assert.deepEqual(point.instanceIds, report.checkpoints[0].instanceIds)
    assert.deepEqual(point.dom, report.checkpoints[0].dom)
  }
  return report
}
