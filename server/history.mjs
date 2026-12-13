import { readPrice, SYMBOL } from './observations.mjs'

const MINUTE = 60_000
const MINUTES = 1440
const MAX_BYTES = 512 * 1024
const PUBLICATION_MS = 2 * MINUTE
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

function candle(row, startMs) {
  const values = [row.open, row.high, row.low, row.close]
  if (values.some(value => typeof value !== 'number'
    && (typeof value !== 'string' || !DECIMAL.test(value)))) return
  const [rawOpen, rawHigh, rawLow, rawClose] = values.map(Number)
  if (rawHigh < Math.max(rawOpen, rawClose) || rawLow > Math.min(rawOpen, rawClose)) return
  const [open, high, low, close] = values.map(readPrice)
  if ([open, high, low, close].includes(undefined)) return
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
    const bar = candle(row, time)
    if (!bar) return
    if (!bars.has(time)) bars.set(time, bar)
  }
  if (bars.size) return [...bars.values()].sort((a, b) => a.startMs - b.startMs)
  // An inclusive end_date can return just the already-known boundary.
  // Unrelated rows or an error payload cannot prove that history ended.
  if (page && payload.values.every(row => startTime(row.datetime) === end && candle(row, end))) return []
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
  const missing = new Set()
  const sparse = new Map()
  const partialStarts = new Set()
  let bars = []
  let flight, abandon, error, firstQuote, liveMinute
  let nextRequest = -Infinity
  let retryAt = -Infinity
  let replaceAfter = -Infinity
  let nextBatch = -Infinity
  let attemptedBefore = -Infinity
  let checkedBefore = -Infinity

  // Bound even multi-day outages to one window. A late observation or
  // published bar can fill any candidate for the faster whole-gap repair.
  function gap(from, end, time) {
    const cutoff = oldestStart(Math.max(time, end))
    const start = Math.max(from, cutoff)
    if (start >= end) return
    for (const minute of missing) if (minute < cutoff) missing.delete(minute)
    const before = missing.size
    for (let minute = start; minute < end; minute += MINUTE) missing.add(minute)
    // A history response can contain newer rows on both sides of a hole.
    for (const bar of bars) missing.delete(bar.startMs)
    if (missing.size > before) retryAt = -Infinity
  }

  function discardSparse(before) {
    checkedBefore = Math.max(checkedBefore, before)
    for (const minute of sparse.keys()) if (minute < checkedBefore) sparse.delete(minute)
    for (const minute of partialStarts) if (minute < checkedBefore) partialStarts.delete(minute)
  }

  function repair(time) {
    if (!peers.size || flight || time < nextRequest) return
    if (missing.size && time >= retryAt) {
      const latest = Math.max(...missing)
      if (latest < oldestStart(time)) missing.clear()
      else if (latest < closedBefore(time)) return start(time, { repairThrough: latest })
    }
    // A known mid-minute join gets one early look for its published open.
    // Both clocks must cross the boundary. Ordinary sparse minutes still batch.
    for (const minute of partialStarts) {
      if (minute < liveMinute && minute < closedBefore(time)) return start(time)
    }
    // Only a newer provider minute can close a sparse one. Give REST time
    // to publish it and batch the whole tail, including minute-stamped feeds.
    if (!sparse.size || time < nextBatch) return
    const before = Math.min(liveMinute, closedBefore(time - PUBLICATION_MS))
    for (const minute of sparse.keys()) {
      if (minute >= before) continue
      if (minute < oldestStart(time) || bars.some(bar => bar.startMs === minute)) sparse.delete(minute)
      else return start(time, { sparseBefore: before })
    }
  }

  function cached(time) {
    const first = oldestStart(time)
    const end = closedBefore(time)
    bars = bars.filter(bar => bar.startMs >= first && bar.startMs < end)
    if (!bars.length) return
    const expected = closedBefore(time - PUBLICATION_MS) - MINUTE
    return { type: 'minutes', data: { symbol: SYMBOL, bars, stale: bars.at(-1).startMs < expected } }
  }

  function start(time, { repairThrough, sparseBefore } = {}) {
    const eligibleBefore = Math.min(liveMinute ?? -Infinity, closedBefore(time))
    const current = startRequest(fetchHistory, apiKey, timeoutMs, time)
    flight = current
    nextRequest = time + MINUTE
    current.done = current.done.then(result => {
      if (flight !== current) return
      flight = undefined
      clearTimeout(abandon)
      if (!result) return
      // A shared request for another reason also checks every eligible
      // start. Keep unresolved minutes in the ordinary sparse retry path.
      for (const minute of partialStarts) if (minute < eligibleBefore) partialStarts.delete(minute)
      nextBatch = time + SPARSE_BATCH_MS
      if (sparseBefore !== undefined) {
        // A valid omission can be a real gap. Allow one more batch for a
        // failed request, without restarting old work on a late correction.
        discardSparse(Array.isArray(result) ? sparseBefore : attemptedBefore)
        attemptedBefore = sparseBefore
      }
      // Charge only a settled repair. An abandoned request can be replaced,
      // and a newer gap observed in flight still deserves its own attempt.
      if (repairThrough !== undefined && Math.max(...missing) <= repairThrough) {
        retryAt = repairThrough + MINUTE + PUBLICATION_MS
        if (time >= retryAt) missing.clear()
      }
      const at = now()
      if (Array.isArray(result)) {
        // Retain previously fetched minutes if a refresh omits them.
        const union = new Map(bars.map(bar => [bar.startMs, bar]))
        for (const bar of result) {
          union.set(bar.startMs, bar)
          missing.delete(bar.startMs)
          sparse.delete(bar.startMs)
          partialStarts.delete(bar.startMs)
        }
        bars = [...union.values()].sort((a, b) => a.startMs - b.startMs)
        error = undefined
      } else {
        error = result
        if (error.code === 'rate-limit') nextRequest = at + 5 * MINUTE
      }
      const message = Array.isArray(result) ? cached(at) : error
      if (message) for (const peer of peers) peer.send(message)
      if (firstQuote !== undefined && bars.length) {
        gap(bars.at(-1).startMs + MINUTE, firstQuote, at)
        firstQuote = undefined
        repair(at)
      }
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
      if (newSecond && minute >= checkedBefore) {
        const count = (sparse.get(minute) ?? 0) + 1
        if (count === 60) {
          sparse.delete(minute)
          partialStarts.delete(minute)
        } else {
          sparse.set(minute, count)
          if (partialStart && !bars.some(bar => bar.startMs === minute)) partialStarts.add(minute)
        }
      }
      missing.delete(minute)
      repair(time)
    },
    add(peer) {
      if (!fetchHistory) return
      peers.add(peer)
      clearTimeout(abandon)
      const time = now()
      const cache = cached(time)
      if (cache) peer.send(cache)
      if (!flight && (!cache || cache.data.stale) && time >= nextRequest) start(time)
      if (!flight && error) peer.send(error)
      // Only initial viewers without cached context need the pending result
      // before their browser connection can close on a stream failure.
      if (!cache) return flight?.done
    },
    remove(peer) {
      if (peers.delete(peer) && !peers.size && flight) {
        // Reloads can rejoin a flight even if the old socket disconnects first.
        abandon = setTimeout(() => {
          const current = flight
          flight = undefined
          const time = now()
          if (time >= replaceAfter) {
            // Replace one abandoned request promptly. Further churn shares
            // the ordinary request cooldown even if it keeps closing tabs.
            nextRequest = time
            replaceAfter = time + MINUTE
          } else {
            error = historyError('provider')
          }
          current?.cancel()
        }, idleMs)
      }
    },
    close() {
      peers.clear()
      clearTimeout(abandon)
      const current = flight
      flight = undefined
      current?.cancel()
    },
  }
}
