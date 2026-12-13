import { readPrice, SYMBOL } from './observations.mjs'

const MINUTE = 60_000
const MINUTES = 1440
const MAX_BYTES = 512 * 1024
const PUBLICATION_MS = 2 * MINUTE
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

function parseHistory(payload, now) {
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

async function requestHistory(fetchHistory, apiKey, signal, requestedAt) {
  let response
  try {
    response = await fetchHistory(ENDPOINT, {
      method: 'GET', headers: { Authorization: 'apikey ' + apiKey }, redirect: 'error', signal,
    })
    if (signal.aborted || response.redirected || !response.ok) {
      return historyError(response.status === 429 ? 'rate-limit' : 'provider')
    }
    const payload = await readBody(response, signal)
    if (payload?.code === 429 && payload.status === 'error') return historyError('rate-limit')
    return parseHistory(payload, requestedAt) ?? historyError('invalid')
  } catch {
    return historyError('provider')
  } finally {
    if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {})
  }
}

// Cache closed minutes independently of the live observation epoch. This
// request runs on viewer demand only, with one shared cache and one flight.
export function createHistory({ apiKey, fetchHistory, now, timeoutMs, idleMs }) {
  const peers = new Set()
  let bars = []
  let flight, abandon, error
  let nextRequest = -Infinity
  let replaceAfter = -Infinity

  function cached(time) {
    const first = oldestStart(time)
    const end = closedBefore(time)
    bars = bars.filter(bar => bar.startMs >= first && bar.startMs < end)
    if (!bars.length) return
    const expected = closedBefore(time - PUBLICATION_MS) - MINUTE
    return { type: 'minutes', data: { symbol: SYMBOL, bars, stale: bars.at(-1).startMs < expected } }
  }

  function start(time) {
    const controller = new AbortController()
    const interrupt = Promise.withResolvers()
    const deadline = setTimeout(() => {
      interrupt.resolve(historyError('timeout'))
      controller.abort()
    }, timeoutMs)
    const current = {
      cancel() { clearTimeout(deadline); interrupt.resolve(); controller.abort() },
      done: undefined,
    }
    flight = current
    nextRequest = time + MINUTE
    current.done = Promise.race([
      requestHistory(fetchHistory, apiKey, controller.signal, time), interrupt.promise,
    ]).then(result => {
      if (flight !== current) return
      flight = undefined
      clearTimeout(deadline)
      clearTimeout(abandon)
      if (!result) return
      const at = now()
      if (Array.isArray(result)) {
        // Retain previously fetched minutes if a refresh omits them.
        const union = new Map(bars.map(bar => [bar.startMs, bar]))
        for (const bar of result) union.set(bar.startMs, bar)
        bars = [...union.values()].sort((a, b) => a.startMs - b.startMs)
        error = undefined
      } else {
        error = result
        if (error.code === 'rate-limit') nextRequest = at + 5 * MINUTE
      }
      const message = Array.isArray(result) ? cached(at) : error
      if (message) for (const peer of peers) peer.send(message)
    })
  }

  return {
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
