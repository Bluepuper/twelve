import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createStream } from '../../server/twelve.mjs'

const key = 'rest-header-only-fixture'
const symbol = 'BTC/USD'
const minute = 60_000
const at = Date.UTC(2025, 0, 10, 12)

function row(startMs, extra) {
  return { datetime: new Date(startMs).toISOString().slice(0, 19).replace('T', ' '),
    open: '101.005', high: '105.10', low: '99', close: '102.01', ...extra }
}

function response(values, extra) {
  return Response.json({ status: 'ok', meta: { symbol, interval: '1min', exchange_timezone: 'Pacific/Honolulu' },
    values, ...extra })
}

function fullMinute(socket, startMs, price) {
  for (let second = 0; second < 60; second++) socket.quote(startMs + second * 1000, price)
}

function harness(t, options) {
  const sockets = []
  const calls = []
  let time = at
  const stream = createStream(key, () => {
    const socket = {
      sent: [], closed: false,
      send(text) { this.sent.push(JSON.parse(text)) },
      close() { this.closed = true },
      accept() {
        this.onopen()
        this.receive({ event: 'subscribe-status', status: 'ok', success: [{ symbol }] })
      },
      quote(startMs, price) { this.receive({ event: 'price', symbol, timestamp: startMs / 1000, price }) },
      receive(data) { this.onmessage({ data: JSON.stringify(data) }) },
    }
    sockets.push(socket)
    return socket
  }, {
    now: () => time,
    fetchHistory(url, options) {
      const pending = Promise.withResolvers()
      calls.push({ url, options, ...pending })
      return pending.promise
    },
    ...options,
  })
  t.after(() => stream.close())

  function join() {
    const viewer = { messages: [], closed: false,
      send(message) { this.messages.push(message) }, close() { this.closed = true } }
    stream.add(viewer)
    return viewer
  }
  return { sockets, calls, stream, join, setTime(value) { time = value } }
}

test('one cold request and subscription for two viewers, with immediate and compact warm results', async t => {
  const { calls, sockets, stream, join } = harness(t)
  const a = join()
  const b = join()
  assert.equal(calls.length, 1)
  assert.equal(sockets.length, 1)
  const target = new URL(calls[0].url)
  assert.equal(target.origin + target.pathname, 'https://api.twelvedata.com/time_series')
  assert.deepEqual(Object.fromEntries(target.searchParams),
    { symbol, interval: '1min', timezone: 'UTC', outputsize: '1441' })
  const { method, headers, redirect } = calls[0].options
  assert.deepEqual({ method, headers, redirect }, { method: 'GET', headers: { Authorization: 'apikey ' + key }, redirect: 'error' })
  const input = [row(at), row(at - minute, { volume: 90, extra: key }), row(at - 3 * minute),
    row(at - minute), row(at + minute), row(at - 1441 * minute), row(at - 1440 * minute)]
  calls[0].resolve(response(input))
  await setImmediate()
  const expected = { type: 'minutes', data: { symbol, stale: false, bars: [at - 1440 * minute,
    at - 3 * minute, at - minute].map(startMs => ({ startMs, open: 101.01, high: 105.1, low: 99, close: 102.01 })) } }
  assert.deepEqual(a.messages, [expected])
  assert.deepEqual(b.messages, [expected])

  const first = sockets[0]
  first.accept()
  assert.deepEqual(first.sent, [{ action: 'subscribe', params: { symbols: symbol } }])
  first.quote(at, 103)
  first.quote(at, 104)
  assert.deepEqual(a.messages.map(message => message.type), ['minutes', 'quote', 'quote'])
  first.quote(at + minute, 105)
  assert.deepEqual(a.messages.at(-1).data.slots[0],
    { startMs: at, open: 103, high: 104, low: 103, close: 104, volume: 2 })
  assert.equal(a.messages.at(-1).data.seq, 1)
  stream.remove(a)
  stream.remove(b)
  const c = join()
  assert.deepEqual(c.messages, [expected])
  assert.equal(calls.length, 1)
  assert.equal(sockets.length, 2)
})

test('late history does not replay or replace the established observation frontier', async t => {
  const { calls, sockets, join } = harness(t)
  const viewer = join()
  const socket = sockets[0]
  socket.accept()
  socket.quote(at - minute, 101)
  socket.quote(at, 102)
  const snapshot = viewer.messages.at(-1).data
  assert.equal(snapshot.closedBeforeMs, at)
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  assert.equal(viewer.messages.at(-1).type, 'minutes')
  socket.quote(at - minute, 99)
  const correction = viewer.messages.at(-1).data
  assert.equal(correction.epoch, snapshot.epoch)
  assert.equal(correction.seq, 2)
  assert.equal(correction.closedBeforeMs, at)
  assert.equal(correction.slot.close, 99)
})

test('a minute forming when requested stays excluded if the response crosses a UTC minute boundary', async t => {
  const { calls, setTime, join } = harness(t)
  const a = join()
  setTime(at + minute)
  calls[0].resolve(response([row(at), row(at - minute)]))
  await setImmediate()
  assert.deepEqual(a.messages[0].data.bars.map(bar => bar.startMs), [at - minute])
})

test('a missing handoff and a partial open share publication checks even while the provider clock stalls', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at + 12_000 })
  const { calls, sockets, join } = harness(t, { now: Date.now })
  const viewers = [join(), join()]
  const socket = sockets[0]
  socket.accept()
  socket.quote(at, 47789.01)
  socket.quote(at, 47838.95)
  calls[0].resolve(response([row(at - 2 * minute)]))
  await setImmediate()
  t.mock.timers.tick(9999)
  assert.equal(calls.length, 1, 'even an overdue gap respects the cold request spacing')
  t.mock.timers.tick(1)
  assert.equal(calls.length, 2)
  calls[1].resolve(response([row(at - 2 * minute)]))
  await setImmediate()
  for (const elapsed of [10_000, 20_000, 20_000]) {
    t.mock.timers.tick(elapsed)
    socket.quote(at, 47841.17)
  }
  t.mock.timers.tick(7999)
  assert.equal(calls.length, 2)
  t.mock.timers.tick(1)
  assert.equal(calls.length, 3, 'gap follow-up and partial-open check share one timer')
  calls[2].resolve(response([row(at, { open: 47851, high: 47863, low: 47769, close: 47846 })]))
  await setImmediate()
  for (const viewer of viewers) {
    assert.equal(viewer.messages.at(-1).data.bars.at(-1).open, 47851)
    assert.ok(!viewer.messages.some(m => m.type === 'snapshot' || m.type === 'event'))
  }
  socket.quote(at + minute, 47842.01)
  const snapshot = viewers[0].messages.at(-1).data
  assert.deepEqual(snapshot.slots[0], { startMs: at, open: 47789.01, high: 47841.17, low: 47789.01,
    close: 47841.17, volume: 5, partialStart: true })
  assert.ok(snapshot.slots.slice(1).every(slot => slot.missing))
  t.mock.timers.tick(20_000)
  socket.quote(at + minute, 47842.02)
  t.mock.timers.tick(19_999)
  assert.equal(calls.length, 3)
  t.mock.timers.tick(1)
  assert.equal(calls.length, 4, 'the final gap check survives a newer published tail')
  socket.onerror(new Error('upstream closed'))
  for (const viewer of viewers) {
    assert.equal(viewer.messages.at(-1).type, 'stream-down')
    assert.equal(viewer.closed, false)
  }
  calls[3].resolve(response([row(at - minute)]))
  await setImmediate()
  for (const viewer of viewers) {
    assert.deepEqual(viewer.messages.slice(-3).map(m => m.type), ['stream-down', 'minutes', 'error'])
    assert.deepEqual(viewer.messages.at(-2).data.bars.map(b => b.startMs), [at - 2 * minute, at - minute, at])
    assert.equal(viewer.messages.filter(m => m.type === 'snapshot').length, 1)
    assert.equal(viewer.closed, true)
  }
})

test('warm recovery checks an interrupted minute and a separate missing minute without a new quote', async t => {
  for (const complete of [false, true]) await t.test(complete ? '60 observed seconds' : 'sparse', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at })
    const { calls, sockets, join, stream } = harness(t, { now: Date.now })
    const initial = join()
    calls[0].resolve(response([row(at - minute)]))
    await setImmediate()
    sockets[0].accept()
    if (complete) fullMinute(sockets[0], at, 103)
    else sockets[0].quote(at, 103)
    stream.remove(initial)
    t.mock.timers.tick(2 * minute + 10_000)
    assert.equal(calls.length, 1, 'no background requests without a viewer')
    const resumed = join()
    sockets[1].accept()
    assert.equal(calls.length, complete ? 1 : 2)
    if (!complete) {
      calls[1].resolve(response([row(at)]))
      await setImmediate()
    }
    t.mock.timers.tick(9999)
    assert.equal(calls.length, complete ? 1 : 2)
    t.mock.timers.tick(1)
    assert.equal(calls.length, complete ? 2 : 3)
    calls.at(-1).resolve(response([row(at + minute)]))
    await setImmediate()
    assert.ok(resumed.messages.every(m => m.type === 'minutes'))
    assert.deepEqual(resumed.messages.at(-1).data.bars.map(b => b.startMs),
      complete ? [at - minute, at + minute] : [at - minute, at, at + minute])
    stream.close()
    t.mock.timers.tick(5 * minute)
    assert.equal(calls.length, complete ? 2 : 3)
  })
})

test('a replacement upstream in the same cold flight still repairs the interrupted minute', async t => {
  const { calls, sockets, join, setTime } = harness(t)
  const first = join()
  sockets[0].accept()
  sockets[0].quote(at, 102)
  sockets[0].onerror()
  assert.equal(first.messages.at(-1).type, 'stream-down')
  const replacement = join()
  sockets[1].accept()
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  assert.ok(first.closed)
  assert.equal(calls.length, 1)
  setTime(at + minute + 20_000)
  sockets[1].quote(at, 103)
  assert.equal(calls.length, 2)
  calls[1].resolve(response([row(at)]))
  await setImmediate()
  assert.equal(replacement.messages.at(-1).data.bars.at(-1).startMs, at)
  assert.ok(!replacement.messages.some(m => m.type === 'snapshot'))
})

test('a mid-minute return after a whole skipped UTC minute flags the new open only until coverage is complete', async t => {
  for (const [advance, delay, partial] of [[1, 25_000, false], [2, 999, false], [2, 1000, true]]) {
    const { calls, sockets, join, setTime } = harness(t)
    const viewer = join()
    const socket = sockets[0]
    socket.accept()
    calls[0].resolve(response([row(at - minute)]))
    await setImmediate()
    fullMinute(socket, at, 101)
    const returned = at + advance * minute
    setTime(returned + delay)
    socket.quote(returned, 105)
    const preview = viewer.messages.at(-2)
    assert.equal(preview.type, 'quote')
    assert.equal(preview.partialStart, partial ? true : undefined)
    socket.quote(returned + 1000, 103)
    const recorded = viewer.messages.at(-1).data.slot
    assert.equal(recorded.partialStart, preview.partialStart)
    assert.equal(recorded.open, 105)
    for (let second = 2; second < 60; second++) socket.quote(returned + second * 1000, 103)
    if (advance > 1) {
      setTime(returned + 20_000)
      socket.quote(returned + 59_000, 104)
      assert.equal(calls.length, 2)
      calls[1].resolve(response([row(returned - minute)]))
      await setImmediate()
    }
    setTime(returned + minute + 20_000)
    socket.quote(returned + minute, 102)
    assert.equal(calls.length, advance > 1 ? 2 : 1, 'full coverage cancels the early open check')
  }
})

test('repair the handoff before batching sparse minutes, in either arrival order', async t => {
  for (const liveFirst of [true, false]) {
    const { calls, sockets, join, setTime } = harness(t)
    const first = join()
    const second = join()
    const socket = sockets[0]
    socket.accept()
    if (liveFirst) socket.quote(at + 5000, 99)
    calls[0].resolve(response([row(at - 2 * minute)]))
    await setImmediate()
    if (!liveFirst) socket.quote(at + 5000, 99)
    setTime(at + 19_999)
    socket.quote(at + 5000, 98)
    assert.equal(calls.length, 1)
    setTime(at + 20_000)
    socket.quote(at + 5000, 98)
    assert.equal(calls.length, 2, 'a published gap need not wait for the next provider timestamp')
    setTime(at + minute)
    socket.quote(at + minute, 97)
    socket.quote(at + minute, 96)
    assert.equal(calls.length, 2)
    const third = join()
    assert.equal(calls.length, 2)
    const snapshot = first.messages.find(message => message.type === 'snapshot').data
    assert.equal(snapshot.fromMs, at + 5000)
    assert.equal(snapshot.closedBeforeMs, at + minute)
    assert.equal(snapshot.slots[0].volume, 3)
    calls[1].resolve(response([row(at - minute), row(at + minute)]))
    await setImmediate()
    for (const peer of [first, second, third]) {
      const { type, data } = peer.messages.at(-1)
      assert.equal(type, 'minutes')
      assert.deepEqual(data.bars.map(bar => bar.startMs), [at - 2 * minute, at - minute])
      assert.equal(peer.messages.filter(message => message.type === 'snapshot').length, 1)
    }
    for (let i = 2; i <= 10; i++) {
      setTime(at + i * minute)
      socket.quote(at + i * minute, 100)
      assert.equal(calls.length, 2 + Math.floor((i - 1) / 3))
      if ((i - 1) % 3 === 0) {
        calls.at(-1).resolve(response(Array.from({ length: i }, (_, j) => row(at + j * minute))))
        await setImmediate()
        for (const peer of [first, second, third]) {
          assert.equal(peer.messages.at(-1).data.bars.at(-1).startMs, at + (i - 1) * minute)
        }
      }
    }
    assert.equal(first.messages.findLast(message => message.type === 'event').data.seq, 10)
  }
})

test('minute-stamped quotes share a published refresh without replaying or replacing observations', async t => {
  const { calls, sockets, join, setTime } = harness(t)
  const viewers = [join(), join()]
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  const socket = sockets[0]
  socket.accept()
  const volumes = [1, 18, 50]
  for (const [i, count] of volumes.entries()) {
    setTime(at + i * minute)
    for (let n = 0; n < count; n++) socket.quote(at + i * minute, 105 + n)
  }
  setTime(at + 3 * minute - 1)
  socket.quote(at + 3 * minute, 103)
  assert.equal(calls.length, 1)
  setTime(at + 3 * minute)
  for (let n = 0; n < 60; n++) socket.quote(at + 3 * minute, 104)
  assert.equal(calls.length, 2)
  calls[1].resolve(response([row(at), row(at + minute), row(at + 2 * minute), row(at + 3 * minute)]))
  await setImmediate()
  for (const viewer of viewers) {
    const snapshot = viewer.messages.filter(message => message.type === 'snapshot')
    const events = viewer.messages.filter(message => message.type === 'event')
    assert.equal(snapshot.length, 1)
    assert.deepEqual([snapshot[0].data.slots[0].volume, ...events.map(event => event.data.slot.volume)], volumes)
    assert.deepEqual(viewer.messages.at(-1).data.bars.map(bar => bar.startMs),
      [at - minute, at, at + minute, at + 2 * minute])
  }
  socket.quote(at + minute, 92)
  const correction = viewers[0].messages.at(-1).data
  assert.equal(correction.seq, 4)
  assert.equal(correction.closedBeforeMs, at + 3 * minute)
  assert.equal(correction.slot.volume, 19)
  assert.equal(correction.slot.close, 92)
})

test('one mid-minute subscription shares an early refresh across warm viewers and preserves the recorded prices', async t => {
  const { calls, sockets, join, setTime } = harness(t)
  setTime(at + 25_000)
  const first = join()
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  const socket = sockets[0]
  socket.accept()
  socket.quote(at, 105)
  assert.equal(first.messages.at(-1).partialStart, true)
  for (let i = 1; i < 35; i++) socket.quote(at, 106)
  const warm = join()
  const preview = warm.messages.at(-1)
  assert.equal(preview.cached, true)
  assert.equal(preview.partialStart, true)
  assert.equal(preview.pending.volume, 35)
  setTime(at + minute + 20_000)
  socket.quote(at, 104)
  assert.equal(calls.length, 2)
  assert.ok(!first.messages.some(m => m.type === 'snapshot'), 'checking REST never closes a slot')
  socket.quote(at + minute, 103)
  assert.equal(calls.length, 2)
  const later = join()
  const recorded = { startMs: at, open: 105, high: 106, low: 104, close: 104, volume: 36, partialStart: true }
  for (const viewer of [first, warm, later]) {
    assert.deepEqual(viewer.messages.at(-1).data.slots[0], recorded)
    assert.equal(viewer.messages.at(-2).partialStart, undefined)
  }
  socket.quote(at, 103)
  assert.deepEqual(first.messages.at(-1).data.slot, { ...recorded, close: 103, low: 103, volume: 37 })
  calls[1].resolve(response([row(at, { open: 100, high: 107, close: 103 })]))
  await setImmediate()
  for (const viewer of [first, warm, later]) {
    assert.equal(viewer.messages.at(-1).data.bars.at(-1).open, 100)
    assert.equal(viewer.messages.filter(m => m.type === 'snapshot').length, 1)
  }
  setTime(at + 2 * minute + 25_000)
  socket.quote(at + 2 * minute, 108)
  assert.equal(calls.length, 2, 'subsequent sparse minutes still batch')
})

test('a new upstream minute after reconnect waits for UTC close and needs no early repair after complete coverage', async t => {
  for (const complete of [false, true]) {
    const { calls, sockets, join, setTime, stream } = harness(t)
    setTime(at - minute)
    const original = join()
    calls[0].resolve(response([row(at - 2 * minute)]))
    await setImmediate()
    sockets[0].accept()
    fullMinute(sockets[0], at - minute, 100)
    assert.equal(original.messages.at(-1).partialStart, undefined)
    stream.remove(original)
    setTime(at + 25_000)
    const joined = join()
    const socket = sockets[1]
    socket.accept()
    socket.quote(at, 101)
    assert.equal(joined.messages.find(m => m.type === 'quote').partialStart, true)
    setTime(at + minute - 1)
    socket.quote(at + minute, 102)
    if (complete) for (let i = 1; i < 60; i++) socket.quote(at + i * 1000, 101)
    assert.equal(calls.length, 1, 'provider time alone cannot start an early refresh')
    setTime(at + minute + 19_999)
    socket.quote(at + minute, 103)
    assert.equal(calls.length, 1)
    setTime(at + minute + 20_000)
    socket.quote(at + minute, 103)
    assert.equal(calls.length, complete ? 1 : 2)
  }
})

test('a failed or omitted early open gets a shared follow-up and honors rate limits', async t => {
  for (const status of [200, 503, 429]) {
    const { calls, sockets, join, setTime } = harness(t)
    const joined = at + 25_000
    setTime(joined)
    const viewer = join()
    calls[0].resolve(response([row(at - minute)]))
    await setImmediate()
    const socket = sockets[0]
    socket.accept()
    socket.quote(at, 106)
    const early = at + minute + 20_000
    setTime(early - 1)
    socket.quote(at + minute, 103)
    assert.equal(calls.length, 1)
    setTime(early)
    socket.quote(at + minute, 104)
    assert.equal(calls.length, 2)
    calls[1].resolve(status === 200 ? response([row(at - minute)]) : new Response(null, { status }))
    await setImmediate()
    const fallback = early + (status === 429 ? 5 : 1) * minute
    setTime(fallback - 1)
    socket.quote(at + minute, 105)
    assert.equal(calls.length, 2)
    setTime(fallback)
    socket.quote(at + minute, 106)
    assert.equal(calls.length, 3)
    calls[2].resolve(response([row(at)]))
    await setImmediate()
    assert.deepEqual(viewer.messages.at(-1).data.bars.map(b => b.startMs), [at - minute, at])
    assert.equal(viewer.messages.find(m => m.type === 'snapshot').data.slots[0].open, 106)
  }
})

test('cancelling a partial-start refresh preserves one replacement without reclassifying an active minute', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, sockets, join, stream, setTime } = harness(t, { historyIdleMs: 10 })
  setTime(at + 25_000)
  const first = join()
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  sockets[0].accept()
  sockets[0].quote(at, 101)
  setTime(at + minute + 25_000)
  sockets[0].quote(at + minute, 102)
  assert.equal(calls.length, 2)
  stream.remove(first)
  t.mock.timers.tick(10)
  assert.equal(calls[1].options.signal.aborted, true)
  const resumed = join()
  const next = sockets[1]
  next.accept()
  next.quote(at + minute, 103)
  assert.equal(resumed.messages.find(m => m.type === 'quote').partialStart, undefined)
  assert.equal(calls.length, 3)
  calls[2].resolve(response([row(at)]))
  await setImmediate()
  setTime(at + 2 * minute + 24_999)
  next.quote(at + 2 * minute, 104)
  assert.equal(calls.length, 3)
  setTime(at + 2 * minute + 25_000)
  next.quote(at + 2 * minute, 104)
  assert.equal(calls.length, 4, 'check the interrupted minute once the rolling limit allows it')
})

test('count distinct seconds, including late fills, and never close a minute by wall time', async t => {
  for (const coverage of ['repeated', 'late fill', 'late correction']) {
    const { calls, sockets, join, setTime } = harness(t)
    join()
    calls[0].resolve(response([row(at - minute)]))
    await setImmediate()
    const socket = sockets[0]
    socket.accept()
    if (coverage === 'repeated') {
      for (let i = 0; i < 59; i++) socket.quote(at, 100)
      setTime(at + 3 * minute)
      socket.quote(at, 101)
    } else {
      for (let i = 0; i < 59; i++) socket.quote(at + i * 1000, 100)
      // Give a late observation a chance to arrive before the batch is due.
      setTime(at + 3 * minute - 1)
      socket.quote(at + minute, 102)
      socket.quote(coverage === 'late fill' ? at + 59_000 : at, 103)
      setTime(at + 3 * minute)
    }
    assert.equal(calls.length, 1)
    socket.quote(at + minute, 104)
    assert.equal(calls.length, coverage === 'late fill' ? 1 : 2, coverage)
  }
})

test('retire a valid omission and bound retries for a failed sparse batch, including rate limits', async t => {
  for (const status of [200, 503, 429]) {
    const { calls, sockets, join, setTime } = harness(t)
    const viewer = join()
    calls[0].resolve(response([row(at - minute)]))
    await setImmediate()
    const socket = sockets[0]
    socket.accept()
    socket.quote(at, 101)
    setTime(at + minute)
    socket.quote(at + minute, 102)
    setTime(at + 3 * minute)
    socket.quote(at + minute, 103)
    assert.equal(calls.length, 2)
    calls[1].resolve(status === 200 ? response([row(at - minute)]) : new Response(null, { status }))
    await setImmediate()
    const eligible = at + (status === 429 ? 8 : 6) * minute
    setTime(eligible - 1)
    socket.quote(at + 1000, 99)
    assert.equal(calls.length, 2)
    setTime(eligible)
    socket.quote(at + minute, 105)
    if (status !== 200) {
      assert.equal(calls.length, 3)
      calls[2].resolve(new Response(null, { status }))
      await setImmediate()
    }
    setTime(at + 15 * minute)
    socket.quote(at + 2000, 97)
    socket.quote(at + minute, 108)
    assert.equal(calls.length, status === 200 ? 2 : 3)
    assert.equal(viewer.messages.at(-1).type, 'quote')
  }
})

test('a fresh warm cache can lag, and a gap still gets a final check at the publication deadline', async t => {
  const { calls, sockets, join, stream, setTime } = harness(t)
  const initial = join()
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  stream.remove(initial)
  setTime(at + minute)
  const viewer = join()
  assert.equal(viewer.messages[0].data.stale, false)
  assert.equal(calls.length, 1)
  const socket = sockets[1]
  socket.accept()
  fullMinute(socket, at + minute, 103)
  assert.equal(calls.length, 1)
  setTime(at + minute + 20_000)
  socket.quote(at + minute + 59_000, 103)
  assert.equal(calls.length, 2)
  calls[1].resolve(response([row(at - minute)]))
  await setImmediate()
  setTime(at + 2 * minute)
  fullMinute(socket, at + 2 * minute, 104)
  assert.equal(calls.length, 2)
  setTime(at + 2 * minute + 20_000)
  socket.quote(at + 2 * minute + 59_000, 104)
  assert.equal(calls.length, 3)
  calls[2].resolve(response([row(at - minute)]))
  await setImmediate()
  setTime(at + 3 * minute)
  fullMinute(socket, at + 3 * minute, 105)
  assert.equal(calls.length, 4)
  calls[3].resolve(response([row(at)]))
  await setImmediate()
  for (let i = 4; i <= 12; i++) {
    setTime(at + i * minute)
    fullMinute(socket, at + i * minute, 101)
  }
  assert.equal(calls.length, 4)
  assert.deepEqual(viewer.messages.filter(message => message.type === 'minutes')
    .map(message => message.data.bars.at(-1).startMs), [at - minute, at - minute, at - minute, at])
})

test('a live jump checks individual published minutes even when the history tail is newer', async t => {
  for (const liveFirst of [true, false]) for (const complete of [true, false]) {
    const { calls, sockets, join, setTime } = harness(t)
    setTime(at + 3 * minute)
    const viewer = join()
    const socket = sockets[0]
    socket.accept()
    const publish = async () => {
      const rows = [row(at - minute), row(at), row(at + 2 * minute)]
      if (complete) rows.push(row(at + minute))
      calls[0].resolve(response(rows))
      await setImmediate()
    }
    if (!liveFirst) await publish()
    socket.quote(at, 99)
    fullMinute(socket, at + 3 * minute, 109)
    if (liveFirst) await publish()
    setTime(at + 4 * minute)
    fullMinute(socket, at + 4 * minute, 110)
    assert.equal(calls.length, complete ? 1 : 2)
    if (!complete) {
      calls[1].resolve(response([row(at + minute)]))
      await setImmediate()
      assert.deepEqual(viewer.messages.at(-1).data.bars.map(bar => bar.startMs),
        [at - minute, at, at + minute, at + 2 * minute])
    }
    for (let i = 5; i <= 9; i++) {
      setTime(at + i * minute)
      fullMinute(socket, at + i * minute, 100)
    }
    assert.equal(calls.length, complete ? 1 : 2)
  }
})

test('a skipped live minute can recover after a cold history failure, but complete minutes do not trigger retries', async t => {
  for (const status of [503, 429]) {
    const { calls, sockets, join, setTime } = harness(t)
    const viewer = join()
    calls[0].resolve(new Response(null, { status }))
    await setImmediate()
    const socket = sockets[0]
    socket.accept()
    fullMinute(socket, at, 100)
    setTime(at + minute)
    socket.quote(at, 99)
    assert.equal(calls.length, 1)
    for (let i = 3; i <= 9; i++) {
      setTime(at + i * minute)
      fullMinute(socket, at + i * minute, 98)
      const eligible = status === 429 ? 5 : 3
      assert.equal(calls.length, i < eligible ? 1 : 2)
      if (i === eligible) {
        calls[1].resolve(response([row(at + minute), row(at + 2 * minute)]))
        await setImmediate()
        assert.equal(viewer.messages.at(-1).type, 'minutes')
        assert.deepEqual(viewer.messages.at(-1).data.bars.map(bar => bar.startMs),
          [at + minute, at + 2 * minute])
      }
    }
    assert.equal(viewer.messages.filter(message => message.type === 'snapshot').length, 1)
  }
})

test('retain a pending gap across detach and reconnect, but late live evidence cancels an unnecessary repair', async t => {
  for (const late of [true, false]) {
    const { calls, sockets, join, stream, setTime } = harness(t)
    const first = join()
    calls[0].resolve(response([row(at - minute)]))
    await setImmediate()
    sockets[0].accept()
    sockets[0].quote(at, 100)
    sockets[0].quote(at + 2 * minute, 103)
    stream.remove(first)
    setTime(at + 2 * minute)
    const next = join()
    const socket = sockets[1]
    socket.accept()
    if (late) socket.quote(at + minute, 101)
    setTime(at + 2 * minute + 20_000)
    socket.quote(at + 2 * minute, 104)
    assert.equal(calls.length, late ? 1 : 2)
    if (!late) {
      calls[1].resolve(response([row(at + minute)]))
      await setImmediate()
      assert.equal(next.messages.at(-1).data.bars.at(-1).startMs, at + minute)
    }
    const restored = next.messages.find(message => message.type === 'snapshot').data
    assert.equal(restored.closedBeforeMs, at + 2 * minute)
    assert.equal(restored.observed.some(bar => bar.startMs === at + minute), late)
  }
})

test('coalesce a long live outage into a shared repair, respect rate limits and stop with the last viewer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, sockets, join, stream, setTime } = harness(t, { historyIdleMs: 10 })
  const first = join()
  const second = join()
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  const socket = sockets[0]
  socket.accept()
  socket.quote(at, 100)
  setTime(at + 75 * minute)
  socket.quote(at + 75 * minute, 90)
  assert.equal(calls.length, 2)
  calls[1].resolve(new Response(null, { status: 429 }))
  await setImmediate()
  for (let i = 76; i <= 79; i++) {
    setTime(at + i * minute)
    socket.quote(at + i * minute, 88)
  }
  assert.equal(calls.length, 2)
  setTime(at + 80 * minute)
  socket.quote(at + 80 * minute, 94)
  assert.equal(calls.length, 3)
  stream.remove(first)
  stream.remove(second)
  t.mock.timers.tick(10)
  assert.equal(calls[2].options.signal.aborted, true)
  calls[2].resolve(response([row(at + 79 * minute)]))
  await setImmediate()
  assert.equal(first.messages.at(-1).type, 'event')
  assert.equal(second.messages.at(-1).type, 'event')
  assert.equal(calls.length, 3)
})

test('abandoning an early or final repair preserves the gap and permits just one prompt replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const final of [false, true]) {
    const { calls, sockets, join, setTime, stream } = harness(t, { historyIdleMs: 10 })
    let viewer = join()
    calls[0].resolve(response([row(at - minute)]))
    await setImmediate()
    const socket = sockets[0]
    socket.accept()
    setTime(at + (final ? 2 : 1) * minute + 20_000)
    socket.quote(at + minute, 100)
    assert.equal(calls.length, 2)
    if (final) {
      // A later published price keeps the cache fresh while the hole remains.
      calls[1].resolve(response([row(at + minute)]))
      await setImmediate()
      setTime(at + 3 * minute + 20_000)
      socket.quote(at + minute, 101)
      assert.equal(calls.length, 3)
    }
    const initial = calls.length
    for (let attempt = 0; attempt < 2; attempt++) {
      stream.remove(viewer)
      t.mock.timers.tick(10)
      assert.equal(calls.at(-1).options.signal.aborted, true)
      viewer = join()
      assert.equal(viewer.messages[0].data.stale, false)
      assert.equal(calls.length, initial + 1, 'rejoin resumes the pending check before a new quote')
      sockets.at(-1).accept()
      sockets.at(-1).quote(at + minute, 102)
      assert.equal(calls.length, initial + 1)
    }
    setTime(at + (final ? 4 : 2) * minute + 20_000)
    sockets.at(-1).quote(at + 2 * minute, 103)
    assert.equal(calls.length, initial + 2)
    calls.at(-1).resolve(response([row(at)]))
    await setImmediate()
    assert.ok(viewer.messages.at(-1).data.bars.some(bar => bar.startMs === at))
  }
})

test('use a publication allowance, then share stale cache and refresh once on the next join', async t => {
  const { calls, join, setTime } = harness(t)
  const a = join()
  calls[0].resolve(response([row(at - minute), row(at - 2 * minute), row(at - 1440 * minute)]))
  await setImmediate()
  setTime(at + 2 * minute)
  const b = join()
  assert.equal(b.messages[0].data.stale, false)
  assert.equal(calls.length, 1)
  setTime(at + 3 * minute)
  const c = join()
  const d = join()
  assert.equal(calls.length, 2)
  assert.equal(c.messages[0].data.stale, true)
  assert.deepEqual(d.messages, c.messages)
  assert.deepEqual(c.messages[0].data.bars.map(bar => bar.startMs), [at - 2 * minute, at - minute])
  calls[1].resolve(response([row(at - minute, { close: 104 }), row(at + 2 * minute)]))
  await setImmediate()
  const updated = c.messages.at(-1)
  assert.equal(updated.data.stale, false)
  assert.deepEqual(updated.data.bars.map(bar => [bar.startMs, bar.close]),
    [[at - 2 * minute, 102.01], [at - minute, 104], [at + 2 * minute, 102.01]])
  for (const viewer of [a, b, d]) assert.deepEqual(viewer.messages.at(-1), updated)
  setTime(at + 3 * 1440 * minute)
  const e = join()
  assert.deepEqual(e.messages, [])
  assert.equal(calls.length, 3)
})

test('conflicting rows reject a whole refresh in either order and preserve the cached minutes', async t => {
  for (const closes of [[103, 104], [104, 103]]) {
    const { calls, join, setTime } = harness(t)
    const first = join()
    calls[0].resolve(response([row(at - minute), row(at - minute, { open: 101.01 })]))
    await setImmediate()
    const accepted = first.messages[0].data.bars
    assert.equal(accepted.length, 1, 'equivalent cent prices deduplicate')

    setTime(at + 3 * minute)
    const second = join()
    calls[1].resolve(response([row(at), ...closes.map(close => row(at - minute, { close }))]))
    await setImmediate()
    for (const viewer of [first, second]) {
      assert.deepEqual(viewer.messages.at(-1), { type: 'history-error', code: 'invalid' })
      assert.equal(viewer.closed, false)
    }
    const warm = join()
    assert.deepEqual(warm.messages[0].data, { symbol, bars: accepted, stale: true })
    assert.deepEqual(warm.messages[1], { type: 'history-error', code: 'invalid' })
  }
})

test('rate limits are shared for five minutes without interrupting quotes', async t => {
  const { calls, sockets, join, setTime } = harness(t)
  const a = join()
  calls[0].resolve(Response.json({ message: key }, { status: 429 }))
  await setImmediate()
  assert.deepEqual(a.messages, [{ type: 'history-error', code: 'rate-limit' }])
  sockets[0].accept()
  sockets[0].quote(at, 102)
  assert.equal(a.messages.at(-1).type, 'quote')
  assert.equal(a.closed, false)
  setTime(at + 4 * minute)
  assert.deepEqual(join().messages[0], { type: 'history-error', code: 'rate-limit' })
  assert.equal(calls.length, 1)
  setTime(at + 5 * minute)
  join()
  assert.equal(calls.length, 2)
})

test('invalid REST responses surface bounded statuses and leave live open', async t => {
  const valid = row(at - minute)
  for (const [label, result, code = 'invalid'] of [
    ['HTTP error', () => new Response(key, { status: 502 }), 'provider'],
    ['redirect', () => new Response(null, { status: 302, headers: { Location: 'https://other.invalid/' } }), 'provider'],
    ['invalid JSON', () => new Response('invalid ' + key)],
    ['declared size', () => new Response('{}', { headers: { 'content-length': '524289' } })],
    ['actual size', () => new Response('x'.repeat(524289))],
    ['row count', () => response(Array(1442).fill(valid))],
    ['provider status', () => response([valid], { status: 'error' })],
    ['symbol', () => response([valid], { meta: { symbol: 'BTC/EUR', interval: '1min' } })],
    ['interval', () => response([valid], { meta: { symbol, interval: '5min' } })],
    ['offset', () => response([{ ...valid, datetime: valid.datetime + '+05:00' }])],
    ['invalid date', () => response([{ ...valid, datetime: '2025-02-30 11:59:00' }])],
    ['seconds', () => response([row(at - 1000)])],
    ['OHLC order before cent rounding', () => response([{ ...valid, open: '105.104' }])],
    ['invalid decimal', () => response([{ ...valid, low: '-10' }])],
    ['unsafe price', () => response([{ ...valid, high: '1000000000000000' }])],
    ['no closed rows', () => response([row(at), row(at + minute)])],
  ]) await t.test(label, async t => {
    const { calls, sockets, join } = harness(t)
    const a = join()
    calls[0].resolve(result())
    await setImmediate()
    assert.deepEqual(a.messages, [{ type: 'history-error', code }])
    assert.equal(sockets[0].closed, false)
  })
})

test('cold stream failure is visible immediately while REST can still render history', async t => {
  const { calls, sockets, join } = harness(t)
  const a = join()
  sockets[0].onerror(new Error(key))
  assert.deepEqual(a.messages, [{ type: 'stream-down', code: 'provider' }])
  assert.equal(a.closed, false)
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  assert.deepEqual(a.messages.map(message => message.type), ['stream-down', 'minutes', 'error'])
  assert.equal(a.closed, true)

  const b = join()
  sockets[1].onerror(new Error(key))
  assert.deepEqual(b.messages.map(message => message.type), ['minutes', 'error'])
  assert.equal(b.closed, true)
  assert.equal(calls.length, 1)
})

test('timeout ends an unresponsive request and ignores its late result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, sockets, join } = harness(t, { historyTimeoutMs: 20 })
  const a = join()
  t.mock.timers.tick(20)
  await setImmediate()
  assert.ok(calls[0].options.signal.aborted)
  assert.deepEqual(a.messages, [{ type: 'history-error', code: 'timeout' }])
  assert.equal(a.closed, false)
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  assert.equal(a.messages.length, 1)
  sockets[0].accept()
  sockets[0].quote(at, 101)
  assert.equal(a.messages.at(-1).type, 'quote')
})

test('a reload can rejoin a pending flight, and final detach or server close cancels it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, sockets, join, stream } = harness(t, { historyIdleMs: 20 })
  const a = join()
  stream.remove(a)
  assert.equal(sockets[0].closed, true)
  t.mock.timers.tick(19)
  assert.equal(calls[0].options.signal.aborted, false)
  const b = join()
  t.mock.timers.tick(20)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.signal.aborted, false)
  stream.remove(b)
  t.mock.timers.tick(20)
  assert.equal(calls[0].options.signal.aborted, true)
  const c = join()
  assert.equal(calls.length, 2)
  calls[0].resolve(response([row(at - minute)]))
  await setImmediate()
  assert.deepEqual([a.messages, b.messages, c.messages], [[], [], []])
  stream.close()
  assert.equal(calls[1].options.signal.aborted, true)
  assert.equal(sockets[2].closed, true)
})

test('repeated abandon and rejoin cannot evade the REST request cooldown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, join, setTime, stream } = harness(t, { historyIdleMs: 20 })
  for (let i = 0; i < 2; i++) {
    stream.remove(join())
    t.mock.timers.tick(20)
  }
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call.options.signal.aborted))
  const third = join()
  assert.deepEqual(third.messages, [{ type: 'history-error', code: 'provider' }])
  assert.equal(calls.length, 2)
  setTime(at + minute)
  const next = join()
  assert.equal(calls.length, 3)
  calls[2].resolve(response([row(at)]))
  await setImmediate()
  assert.equal(next.messages.at(-1).type, 'minutes')
})
