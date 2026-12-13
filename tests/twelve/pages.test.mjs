import assert from 'node:assert/strict'
import { on } from 'node:events'
import test from 'node:test'
import { startServer } from '../../server/server.mjs'

const minute = 60_000
const day = 1440 * minute
const at = Date.UTC(2025, 1, 1, 12, 34)
const apiKey = 'dummy-page-key'
const symbol = 'BTC/USD'
const headers = { 'X-Chart-History': '1' }
const before = at - day

function row(ms, extra) {
  return { datetime: new Date(ms).toISOString().slice(0, 19).replace('T', ' '),
    open: '10.005', high: '11', low: '9.5', close: 10, ...extra }
}

function response(values, extra) {
  return Response.json({ status: 'ok', meta: { symbol, interval: '1min' }, values, ...extra })
}

async function local(t, fetchHistory, options) {
  const server = await startServer({ port: 0, apiKey, now: () => at, fetchHistory,
    openSocket: () => { throw new Error('Unexpected live subscription') }, ...options })
  t.after(() => server.close())
  return (end = before, init) => fetch(server.origin + '/twelve?before=' + end, { headers, ...init })
}

test('consecutive UTC pages exclude the cursor, normalize prices and preserve holes', async t => {
  const requests = []
  const page = await local(t, (url, options) => {
    requests.push({ url: new URL(url), options })
    if (requests.length === 1) {
      return response(Array.from({ length: 1441 }, (_, i) => row(before - i * minute)))
    }
    const end = before - day
    return response([row(end - minute, { volume: 123, extra: apiKey }), row(end - day - minute),
      row(end - day), row(end - minute), row(end + minute)])
  })
  const result = await page()
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('cache-control'), 'no-store')
  const first = await result.json()
  assert.equal(first.symbol, symbol)
  assert.deepEqual(first.bars.map(bar => bar.startMs),
    Array.from({ length: 1440 }, (_, i) => before - day + i * minute))
  const second = await (await page(first.bars[0].startMs)).json()
  assert.deepEqual(second, { symbol, bars: [before - 2 * day, before - day - minute]
    .map(startMs => ({ startMs, open: 10.01, high: 11, low: 9.5, close: 10 })) })
  assert.deepEqual(await (await page()).json(), first)
  assert.equal(requests.length, 2)
  for (const [index, { url, options }] of requests.entries()) {
    assert.equal(url.origin + url.pathname, 'https://api.twelvedata.com/time_series')
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      symbol, interval: '1min', timezone: 'UTC', outputsize: '1441',
      end_date: ['2025-01-31 12:34:00', '2025-01-30 12:34:00'][index],
    })
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    assert.deepEqual(options.headers, { Authorization: 'apikey ' + apiKey })
  }
})

test('reject invalid cursors, extra parameters, foreign origins and unconfigured providers before fetch', async t => {
  let calls = 0
  const provider = () => { calls++; return response([]) }
  const page = await local(t, provider)
  for (const end of [before + 1, at + minute, -before, 'NaN', '1e12', before + '&symbol=ETH',
    before + '&before=' + before, before + '?before=' + before]) {
    assert.equal((await page(end)).ok, false)
  }
  for (const init of [{ method: 'POST' }, { method: 'HEAD' }, { headers: {} },
    { headers: { ...headers, Origin: 'https://another.invalid' } },
    { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } }]) {
    assert.equal((await page(before, init)).ok, false)
  }
  const replay = await local(t, provider, { apiKey: undefined })
  assert.equal((await replay()).status, 503)
  const offline = await local(t, undefined)
  assert.equal((await offline()).status, 503)
  assert.equal(calls, 0)
})

test('only a valid empty result or inclusive boundary means exhaustion', async t => {
  const replies = [
    () => response([], { status: 'error', message: apiKey }),
    () => response([row(before + minute)]),
    () => response([row(before - minute), row(before - 2 * minute, { low: '12' })]),
    () => new Response(apiKey, { status: 502 }),
    () => response([row(before), row(before, { open: 10.01 })]),
    () => response([]),
  ]
  const page = await local(t, () => replies.shift()())
  for (let i = 0; i < 4; i++) {
    const failed = await page()
    assert.equal(failed.status, 502)
    assert.equal(await failed.text(), '')
  }
  for (const cursor of [before, before, at - 31 * day]) {
    assert.deepEqual(await (await page(cursor)).json(), { symbol, bars: [] })
  }
  assert.equal(replies.length, 0)
})

test('conflicting rows never enter the page cache and a later valid response can recover', async t => {
  const valid = row(before - minute)
  const boundary = [row(before), row(before, { high: 12 })]
  const replies = [
    response([valid, { ...valid, high: 12 }]),
    response(boundary),
    response([...boundary, valid, { ...valid, high: 11 }]),
  ]
  const page = await local(t, () => replies.shift())
  assert.equal((await page()).status, 502)
  assert.equal((await page()).status, 502, 'a conflicting boundary cannot prove exhaustion')
  const { bars } = await (await page()).json()
  assert.equal(bars.length, 1)
  assert.equal(bars[0].high, 11)
  assert.equal(replies.length, 0)
})

test('six new pages per rolling minute, evicting the least recently used page first', async t => {
  let time = at, calls = 0
  const page = await local(t, () => { calls++; return response([]) }, { now: () => time })
  for (let i = 1; i <= 6; i++) assert.equal((await page(at - i * day)).status, 200)
  assert.equal((await page()).status, 200)
  time += 10_001
  const limited = await page(at - 7 * day)
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '50')
  assert.equal(calls, 6)
  time = at + minute
  for (let i = 7; i <= 9; i++) assert.equal((await page(at - i * day)).status, 200)
  await page()
  assert.equal(calls, 9)
  await page(at - 2 * day)
  assert.equal(calls, 10)
  time += 5 * minute
  await page()
  assert.equal(calls, 11)
})

test('provider rate limits cool all pages for five minutes without hiding cached prices', async t => {
  for (const limited of [new Response(apiKey, { status: 429 }),
    Response.json({ status: 'error', code: 429, message: apiKey })]) {
    let time = at, calls = 0
    const page = await local(t, () => ++calls === 2 ? limited : response([row(before - minute)]),
      { now: () => time })
    assert.equal((await page()).status, 200)
    const failure = await page(before - day)
    assert.equal(failure.status, 429)
    assert.equal(failure.headers.get('retry-after'), '300')
    assert.equal(await failure.text(), '')
    time += 4 * minute
    assert.equal((await page(before - 2 * day)).headers.get('retry-after'), '60')
    assert.equal((await page()).status, 200)
    assert.equal(calls, 2)
    time += minute
    assert.equal((await page()).status, 200)
    assert.equal(calls, 3)
  }
})

test('the page budget leaves cold history and live quotes independent', { timeout: 5000 }, async t => {
  let time = at, subscriptions = 0, requests = 0
  const upstream = { close() {}, send() {} }
  const server = await startServer({ port: 0, apiKey, now: () => time,
    openSocket() { subscriptions++; return upstream },
    fetchHistory(url) {
      requests++
      if (new URL(url).searchParams.has('end_date')) return response([])
      return response([row(time - minute)])
    },
  })
  t.after(() => server.close())
  for (let i = 1; i <= 7; i++) {
    const result = await fetch(server.origin + '/twelve?before=' + (at - i * day), { headers })
    assert.equal(result.status, i === 7 ? 429 : 200)
  }
  const viewer = new WebSocket(server.origin.replace('http:', 'ws:') + '/twelve', {
    headers: { Origin: server.origin },
  })
  const messages = on(viewer, 'message')
  const next = async () => JSON.parse((await messages.next()).value[0].data)
  assert.equal((await next()).data.bars[0].startMs, at - minute)
  const push = data => upstream.onmessage({ data: JSON.stringify(data) })
  upstream.onopen()
  push({ event: 'subscribe-status', status: 'ok', success: [{ symbol }] })
  const quote = () => push({ event: 'price', symbol, timestamp: time / 1000, price: 11 })
  quote()
  assert.equal((await next()).type, 'quote')
  time += minute
  quote()
  assert.equal((await next()).type, 'quote')
  assert.equal((await next()).type, 'snapshot')
  assert.equal(requests, 7)
  assert.equal(subscriptions, 1)
})

test('timeouts and server shutdown abort pending page requests even if the provider never settles',
  { timeout: 5000 }, async t => {
    const signals = []
    const started = Promise.withResolvers()
    const fetchHistory = (_, { signal }) => {
      signals.push(signal)
      if (signals.length === 2) started.resolve()
      return new Promise(() => {})
    }
    const page = await local(t, fetchHistory, { historyTimeoutMs: 20 })
    assert.equal((await page()).status, 504)
    assert.equal(signals[0].aborted, true)
    const server = await startServer({ port: 0, apiKey, fetchHistory })
    const pending = fetch(server.origin + '/twelve?before=' + before, { headers })
    await started.promise
    await server.close()
    assert.equal((await pending).status, 503)
    assert.equal(signals[1].aborted, true)
  })
