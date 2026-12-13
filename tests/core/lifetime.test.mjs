import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { ChartState } from '../../dist/core/index.js'
import { FOCUS, MINUTE, SERIES } from '../../fixtures/minutes.mjs'
import { createReplay } from '../../server/replay.mjs'

function retainHandle(action) {
  const owner = { events: 0 }
  const state = new ChartState({
    timeframeMs: MINUTE,
    onStatus: () => owner.events++,
    onDestroy: () => owner.events++,
  }, () => owner.events++)
  const input = state.setSeries(SERIES)
  const server = createReplay({ fromMs: FOCUS + MINUTE - 86_400_000 })
  assert.ok(input.setHistory(server.snapshot()))
  state.inspect(FOCUS, 101, 99)
  state.pin()
  const bucket = new WeakRef(state.bucket(FOCUS))
  const evidence = new WeakRef(state.detail.seen)
  if (action === 'replace') state.setSeries({ ...SERIES, symbol: 'OTHER' })
  else if (action === 'disconnect') input.disconnected()
  else state.destroy()
  return {
    input, bucket, evidence, owner: new WeakRef(owner),
    // Also keep the destroyed state alive to verify it released host callbacks.
    destroyed: action === 'destroy' ? state : null,
  }
}

test('saved input callbacks retain neither a discarded day of data nor its chart owner', {
  skip: typeof globalThis.gc !== 'function' && 'Run npm run test:core for the explicit GC test.',
}, async () => {
  const retained = ['destroy', 'replace', 'disconnect'].map(retainHandle)
  for (let i = 0; i < 8; i++) {
    await setImmediate()
    globalThis.gc()
  }
  for (const item of retained) {
    assert.equal(item.bucket.deref(), undefined)
    assert.equal(item.evidence.deref(), undefined)
    assert.equal(item.owner.deref(), undefined)
    assert.equal(item.input.setHistory(null), false)
    item.input.push(null)
    item.input.disconnected()
    item.destroyed?.destroy()
  }
})
