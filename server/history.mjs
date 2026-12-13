import { readPrice, SYMBOL } from './observations.mjs'

const MINUTE = 60_000
const MINUTES = 1440
const MAX_BYTES = 512 * 1024
const PUBLICATION_MS = 2 * MINUTE
const FIRST_CHECK_MS = 20_000
const NEXT_CHECK_MS = FIRST_CHECK_MS + MINUTE
const MIN_REQUEST_SPACING = 10_000
const SPARSE_BATCH_MS = 3 * MINUTE
const PAGE_TTL = 5 * MINUTE
const ENDPOINT = 'https://api.twelvedata.com/time_series?' + new URLSearchParams({
  symbol: SYMBOL, interval: '1min', timezone: 'UTC', outputsize: String(MINUTES + 1),
})
const DECIMAL = /^\d+(?:\.\d+)?$/
const UTC_MINUTE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/

const closedBefore = now => Math.floor(now / MINUTE) * MINUTE
const oldestStart = now => closedBefore(now) - MINUTES * MINUTE

function historyError(code) {
  return { type: 'history-error', code }
}

function startTime(value) {
  if (typeof value !== 'string' || !UTC_MINUTE.test(value)) return NaN
  const iso = value.replace(' ', 'T') + '.000Z'
  const ms = Date.parse(iso)
  if (Number.isFinite(ms) && new Date(ms).toISOString() === iso) return ms
  return NaN
}

function candle(row, startMs, prior) {
  const values = [row.open, row.high, row.low, row.close]
  if (values.some(value => typeof value !== 'number'
    && (typeof value !== 'string' || !DECIMAL.test(value)))) return
  const [rawOpen, rawHigh, rawLow, rawClose] = values.map(Number)
  if (rawHigh < Math.max(rawOpen, rawClose) || rawLow > Math.min(rawOpen, rawClose)) return
  const [open, high, low, close] = values.map(readPrice)
  if ([open, high, low, close].includes(undefined)) return
  // No revision order exists within a response. Duplicates must agree to the cent.
  if (prior && (prior.open !== open || prior.high !== high || prior.low !== low || prior.close !== close)) return
  return { startMs, open, high, low, close }
}

function parseHistory(payload, now, page) {
  if (payload?.status !== 'ok' || payload.meta?.symbol !== SYMBOL || payload.meta.interval !== '1min'
    || !Array.isArray(payload.values) || payload.values.length > MINUTES + 1) return
  const first = oldestStart(now)
  const end = closedBefore(now)
  const bars = new Map()
  for (const row of payload.values) {
    const time = startTime(row?.datetime)
    if (!Number.isFinite(time)) return
    if (time < first || time >= end) continue
    const bar = candle(row, time, bars.get(time))
    if (!bar) return
    bars.set(time, bar)
  }
  if (bars.size) return [...bars.values()].sort((a, b) => a.startMs - b.startMs)
  if (!page) return
  // An inclusive end_date can return just the already-known boundary.
  // Unrelated or conflicting rows cannot prove that history ended.
  let boundary
  for (const row of payload.values) {
    if (startTime(row.datetime) !== end) return
    boundary = candle(row, end, boundary)
    if (!boundary) return
  }
  return []
}

async function readBody(response, signal) {
  if (Number(response.headers.get('content-length')) > MAX_BYTES || !response.body) return
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    let bytes = 0
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let body = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(body + decoder.decode())
      bytes += value.byteLength
      if (bytes > MAX_BYTES) return
      body += decoder.decode(value, { stream: true })
    }
  } catch {
    return
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

async function requestHistory(fetchHistory, apiKey, signal, requestedAt, page) {
  let response
  try {
    const endpoint = new URL(ENDPOINT)
    if (page) {
      const utc = new Date(requestedAt).toISOString().slice(0, 19).replace('T', ' ')
      endpoint.searchParams.set('end_date', utc)
    }
    response = await fetchHistory(endpoint.href, {
      method: 'GET', headers: { Authorization: 'apikey ' + apiKey }, redirect: 'error', signal,
    })
    if (signal.aborted || response.redirected || !response.ok) {
      return historyError(response.status === 429 ? 'rate-limit' : 'provider')
    }
    const payload = await readBody(response, signal)
    if (payload?.code === 429 && payload.status === 'error') return historyError('rate-limit')
    return parseHistory(payload, requestedAt, page) ?? historyError('invalid')
  } catch {
    return historyError('provider')
  } finally {
    if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {})
  }
}

function startRequest(fetchHistory, apiKey, timeoutMs, time, page = false) {
  const controller = new AbortController()
  const interrupt = Promise.withResolvers()
  const deadline = setTimeout(() => {
    interrupt.resolve(historyError('timeout'))
    controller.abort()
  }, timeoutMs)
  const done = Promise.race([
    requestHistory(fetchHistory, apiKey, controller.signal, time, page), interrupt.promise,
  ]).finally(() => clearTimeout(deadline))
  return {
    done,
    cancel() { clearTimeout(deadline); interrupt.resolve(); controller.abort() },
  }
}

// Older pages can land on a different instance from the live socket. Keep
// their cache and request budget separate from the rolling day and its refreshes.
export function createHistoryPages({ apiKey, fetchHistory, now = Date.now, timeoutMs = 8_000 }) {
  const cache = new Map()
  const flights = new Map()
  const attempts = []
  let limitedUntil = -Infinity
  let closed = false

  function evict(before) {
    clearTimeout(cache.get(before).timer)
    cache.delete(before)
  }

  function send(res, body) {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(body)
  }

  function limit(res, delayMs) {
    res.writeHead(429, { 'Retry-After': Math.ceil(delayMs / 1000) }).end()
  }

  function start(before, time) {
    attempts.push(time)
    const { done, cancel } = startRequest(fetchHistory, apiKey, timeoutMs, before, true)
    const current = { cancel, readers: new Set() }
    flights.set(before, current)
    void done.then(result => {
      if (flights.get(before) !== current) return
      flights.delete(before)
      if (Array.isArray(result)) {
        const body = JSON.stringify({ symbol: SYMBOL, bars: result })
        const timer = setTimeout(() => cache.delete(before), PAGE_TTL).unref()
        cache.set(before, { body, expires: now() + PAGE_TTL, timer })
        if (cache.size > 8) evict(cache.keys().next().value)
        for (const res of current.readers) send(res, body)
      } else if (result.code === 'rate-limit') {
        limitedUntil = now() + 5 * MINUTE
        for (const res of current.readers) limit(res, 5 * MINUTE)
      } else {
        for (const res of current.readers) res.writeHead(result.code === 'timeout' ? 504 : 502).end()
      }
    })
    return current
  }

  return {
    handle(req, res) {
      const match = /^\?before=([1-9]\d{0,12})$/.exec(req.url.slice(req.url.indexOf('?')))
      if (!match) return res.writeHead(404).end()
      if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end()
      const site = req.headers['sec-fetch-site']
      if (req.headers['x-chart-history'] !== '1' || (site && site !== 'same-origin')) {
        return res.writeHead(403).end()
      }
      if (closed || !apiKey || !fetchHistory) return res.writeHead(503).end()
      const before = Number(match[1])
      const time = now()
      if (before % MINUTE || before > closedBefore(time)) return res.writeHead(400).end()
      const hit = cache.get(before)
      if (hit && hit.expires > time) {
        // Refresh recency without extending the lifetime of the prices.
        cache.delete(before)
        cache.set(before, hit)
        return send(res, hit.body)
      }
      if (hit) evict(before)
      let current = flights.get(before)
      if (!current) {
        // Leave room for cold history and refreshes even during rapid panning.
        while (attempts.length && attempts[0] <= time - MINUTE) attempts.shift()
        if (time < limitedUntil) return limit(res, limitedUntil - time)
        if (attempts.length >= 6) return limit(res, attempts[0] + MINUTE - time)
        current = start(before, time)
      }
      if (current.readers.size >= 8) return limit(res, 1000)
      current.readers.add(res)
      res.once('close', () => {
        current.readers.delete(res)
        if (!current.readers.size && flights.get(before) === current) {
          flights.delete(before)
          current.cancel()
        }
      })
    },
    close() {
      closed = true
      for (const before of cache.keys()) evict(before)
      for (const { readers, cancel } of flights.values()) {
        cancel()
        for (const res of readers) res.writeHead(503).end()
      }
      flights.clear()
    },
  }
}

// Cache closed minutes independently of the live observation epoch. Joins
// and live repairs share one cache, request and cooldown.
export function createHistory({ apiKey, fetchHistory, now, timeoutMs, idleMs }) {
  const peers = new Set()
  const sparse = new Map()
  const urgent = new Map()
  let bars = []
  let flight, abandon, wake, error, firstQuote, liveMinute
  let nextRequest = -Infinity
  let lastRequest = -Infinity
  let rollingLimit = -Infinity
  let nextUrgent = -Infinity
  let replaceAfter = -Infinity
  let nextBatch = -Infinity
  let attemptedBefore = -Infinity
  let checkedBefore = -Infinity

  // A missing minute, partial open or interrupted feed deserves an early
  // publication check. Keep settled omissions until expiry so reconnects
  // cannot restart the same work. Ordinary sparse quotes still batch.
  function prioritize(minute, missing = false) {
    if (!urgent.has(minute)) urgent.set(minute, { missing, due: minute + MINUTE + FIRST_CHECK_MS })
  }

  function gap(from, end, time) {
    const start = Math.max(from, oldestStart(Math.max(time, end)))
    if (start >= end) return
    // A history response can contain newer rows on both sides of a hole.
    const published = new Set(bars.map(bar => bar.startMs))
    for (let minute = start; minute < end; minute += MINUTE) {
      if (!published.has(minute) && !sparse.has(minute)) prioritize(minute, true)
    }
  }

  function checkTail(time) {
    const end = bars.at(-1).startMs + MINUTE
    gap(Math.max(end, (liveMinute ?? -Infinity) + MINUTE), closedBefore(time), time)
  }

  function discardSparse(before) {
    checkedBefore = Math.max(checkedBefore, before)
    for (const minute of sparse.keys()) if (minute < checkedBefore) sparse.delete(minute)
  }

  // Timers only request published prices. They never close a quote slot or
  // change its provider timestamp, even when the socket goes quiet.
  function repair(time) {
    clearTimeout(wake)
    if (!peers.size || flight) return
    const cutoff = oldestStart(time)
    let due = Infinity
    for (const [minute, check] of urgent) {
      if (minute < cutoff) urgent.delete(minute)
      else due = Math.min(due, check.due)
    }
    due = Math.max(due, nextUrgent)
    if (time >= due) return start(time)
    // A normal sparse batch still needs evidence from a later provider
    // minute. Late fills can eliminate the need for that request entirely.
    let batch = Infinity
    for (const minute of sparse.keys()) {
      if (minute < cutoff) sparse.delete(minute)
      else if (minute < liveMinute) batch = Math.min(batch, minute + MINUTE + PUBLICATION_MS)
    }
    batch = Math.max(batch, nextBatch, nextRequest)
    if (time >= batch) {
      return start(time, { sparseBefore: Math.min(liveMinute, closedBefore(time - PUBLICATION_MS)) })
    }
    const next = Math.min(due, batch)
    if (Number.isFinite(next)) wake = setTimeout(() => repair(now()), next - time).unref()
  }

  function cached(time) {
    const first = oldestStart(time)
    const end = closedBefore(time)
    bars = bars.filter(bar => bar.startMs >= first && bar.startMs < end)
    if (!bars.length) return
    const expected = closedBefore(time - PUBLICATION_MS) - MINUTE
    return { type: 'minutes', data: { symbol: SYMBOL, bars, stale: bars.at(-1).startMs < expected } }
  }

  function start(time, { sparseBefore } = {}) {
    clearTimeout(wake)
    const cold = !bars.length
    // Only charge work that was due when this request started. A boundary
    // crossed in flight or abandoned request must not consume a check.
    const checks = [...urgent].filter(([, check]) => check.due <= time)
    const current = startRequest(fetchHistory, apiKey, timeoutMs, time)
    flight = current
    // At most two starts in any trailing minute, including a cold request
    // and cancellations. The other six requests are reserved for paging.
    rollingLimit = lastRequest + MINUTE
    lastRequest = time
    nextUrgent = Math.max(time + MIN_REQUEST_SPACING, rollingLimit)
    nextRequest = time + MINUTE
    current.done = current.done.then(result => {
      if (flight !== current) return
      flight = undefined
      clearTimeout(abandon)
      if (!result) return
      for (const [minute, check] of checks) {
        const end = minute + MINUTE
        check.due = time < end + NEXT_CHECK_MS ? end + NEXT_CHECK_MS
          : time < end + PUBLICATION_MS ? end + PUBLICATION_MS : Infinity
      }
      nextBatch = time + SPARSE_BATCH_MS
      if (sparseBefore !== undefined) {
        // A valid omission can be a real gap. Allow one more batch for a
        // failed request, without restarting old work on a late correction.
        discardSparse(Array.isArray(result) ? sparseBefore : attemptedBefore)
        attemptedBefore = sparseBefore
      }
      const at = now()
      if (Array.isArray(result)) {
        // Retain previously fetched minutes if a refresh omits them.
        const union = new Map(bars.map(bar => [bar.startMs, bar]))
        for (const bar of result) {
          union.set(bar.startMs, bar)
          sparse.delete(bar.startMs)
          urgent.delete(bar.startMs)
        }
        bars = [...union.values()].sort((a, b) => a.startMs - b.startMs)
        error = undefined
      } else {
        error = result
        if (error.code === 'rate-limit') nextRequest = nextUrgent = at + 5 * MINUTE
      }
      const message = Array.isArray(result) ? cached(at) : error
      if (message) for (const peer of peers) peer.send(message)
      if (firstQuote !== undefined && bars.length) {
        gap(bars.at(-1).startMs + MINUTE, firstQuote, at)
        firstQuote = undefined
      }
      if (cold && bars.length) checkTail(at)
      repair(at)
    })
  }

  return {
    observe(timestampMs, newSecond, partialStart) {
      if (!fetchHistory || !peers.size) return
      const time = now()
      const minute = closedBefore(timestampMs)
      if (liveMinute === undefined || minute > liveMinute) {
        const previous = liveMinute ?? bars.at(-1)?.startMs
        if (previous === undefined) firstQuote = minute
        else if (previous + MINUTE < minute) gap(previous + MINUTE, minute, time)
        liveMinute = minute
        discardSparse(oldestStart(Math.max(time, minute)))
      }
      if (urgent.get(minute)?.missing) urgent.delete(minute)
      if (newSecond && minute >= checkedBefore && (sparse.has(minute) || !bars.some(bar => bar.startMs === minute))) {
        const count = (sparse.get(minute) ?? 0) + 1
        if (count === 60) {
          sparse.delete(minute)
          urgent.delete(minute)
        } else {
          sparse.set(minute, count)
          if (partialStart) prioritize(minute)
        }
      }
      repair(time)
    },
    add(peer) {
      if (!fetchHistory) return
      peers.add(peer)
      clearTimeout(abandon)
      const time = now()
      const cache = cached(time)
      if (cache) {
        peer.send(cache)
        if (peers.size === 1) checkTail(time)
      }
      if (!flight && (!cache || cache.data.stale) && time >= nextRequest) start(time)
      else repair(time)
      if (!flight && error) peer.send(error)
    },
    pending() { return flight?.done },
    interrupted() {
      // A failed socket can still have viewers waiting for the current
      // history request when another viewer opens a replacement stream.
      if (sparse.has(liveMinute)) prioritize(liveMinute)
    },
    remove(peer) {
      if (!peers.delete(peer) || peers.size) return
      clearTimeout(wake)
      if (flight) {
        // Reloads can rejoin a flight even if the old socket disconnects first.
        abandon = setTimeout(() => {
          const current = flight
          flight = undefined
          const time = now()
          if (time >= replaceAfter) {
            // Replace one abandoned request promptly. Further churn shares
            // the ordinary request cooldown even if it keeps closing tabs.
            nextRequest = nextUrgent = Math.max(time, rollingLimit)
            replaceAfter = time + MINUTE
          } else {
            nextUrgent = nextRequest
            error = historyError('provider')
          }
          current?.cancel()
        }, idleMs)
      }
    },
    close() {
      peers.clear()
      clearTimeout(wake)
      clearTimeout(abandon)
      const current = flight
      flight = undefined
      current?.cancel()
    },
  }
}
