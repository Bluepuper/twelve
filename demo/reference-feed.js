// The application owns transport and cancellation. No browser globals are read
// on import, so the same adapter works against the loopback server from Node.
export function openFeed(series, {
  session, create = session === undefined, origin = location.origin, ...options
}) {
  const url = new URL('/feed/' + (session ?? crypto.randomUUID()), origin)
  url.searchParams.set('symbol', series.symbol)
  if (create) url.searchParams.set('create', '1')
  return subscribe(url, options, false)
}

export const QUOTES = { symbol: 'BTC/USD', baseMs: 1000, tickSize: .01 }

export function openQuotes(series, { origin = location.origin, endpoint = '/twelve', ...options }) {
  return subscribe(new URL(endpoint, origin), options, true)
}

// Older minutes are an independent, user-driven read. They never touch the
// socket cursor, heartbeat deadline or connection retry counter.
export function historyPager({ endpoint = '/twelve', origin = location.origin, request = fetch, notice }) {
  let pending
  let endedAt
  let retryAt = 0

  function cancel() {
    if (!pending) return
    clearTimeout(pending.deadline)
    pending.controller.abort()
    pending = undefined
    notice('')
  }

  async function load(beforeMs, input) {
    if (pending) return
    if (beforeMs === endedAt) return notice('No more history available.')
    if (Date.now() < retryAt) return
    const url = new URL(endpoint, origin)
    url.searchParams.set('before', String(beforeMs))
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), 10_000)
    pending = { controller, deadline }
    notice('Loading chart history…')
    try {
      const response = await request(url, {
        mode: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'X-Chart-History': '1' }, signal: controller.signal,
      })
      if (pending?.controller !== controller) return
      if (response.status === 429) {
        const seconds = Number(response.headers.get('Retry-After'))
        retryAt = Date.now() + (Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 60) * 1_000
        notice('History rate limited until ' + new Date(retryAt).toISOString().slice(11, 19) + ' UTC.')
        return
      }
      if (!response.ok) throw new Error('History unavailable')
      const page = await response.json()
      if (pending?.controller !== controller) return
      controller.signal.throwIfAborted()
      const result = input.setMinutePage(beforeMs, page)
      if (result === 'rejected') throw new Error('History rejected')
      if (result === 'end') endedAt = beforeMs
      notice(result === 'end' ? 'No more history available.' : '')
      return result
    } catch {
      if (pending?.controller !== controller) return
      retryAt = Date.now() + 2_000
      notice('Could not load history. Pan again to retry.')
    } finally {
      clearTimeout(deadline)
      if (pending?.controller === controller) pending = undefined
    }
  }

  return { cancel, load }
}

function expandSnapshot(data) {
  const { symbol, epoch, seq, fromMs, closedBeforeMs, observed, missingCount } = data
  const second = 1000
  const aligned = ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 8.64e15 && ms % second === 0
  if (data.encoding !== 'sparse-v1' || 'slots' in data || symbol !== QUOTES.symbol
    || typeof epoch !== 'string' || !epoch.trim() || !Number.isSafeInteger(seq) || seq < 1
    || !aligned(fromMs) || !aligned(closedBeforeMs) || !Number.isSafeInteger(missingCount)
    || missingCount < 0 || !Array.isArray(observed) || observed.length > seq) return
  const count = (closedBeforeMs - fromMs) / second
  if (count < 1 || count > 86_400 || observed.length + missingCount !== count) return

  const slots = new Array(count)
  for (const bar of observed) {
    if (!bar || typeof bar !== 'object' || Array.isArray(bar) || 'empty' in bar || 'missing' in bar) return
    const { startMs, open, high, low, close, volume } = bar
    if (!aligned(startMs) || startMs < fromMs || startMs >= closedBeforeMs) return
    const index = (startMs - fromMs) / second
    if (slots[index] || ![open, high, low, close].every(price => Number.isFinite(price) && price > 0)
      || low > Math.min(open, close) || high < Math.max(open, close)
      || !Number.isSafeInteger(volume) || volume < 1) return
    slots[index] = bar
  }
  // Absent indices are unobserved seconds. Keep the chart's dense Snapshot
  // contract identical for the compact and legacy relay encodings.
  for (let i = 0; i < count; i++) slots[i] ??= { startMs: fromMs + i * second, missing: true }
  return { symbol, epoch, seq, fromMs, closedBeforeMs, slots }
}

function subscribe(url, {
  delayMs = 0, timeoutMs, snapshot, event, disconnected, quote, minutes, historyError, streamDown,
  socket: createSocket = endpoint => new WebSocket(endpoint),
}, quotes) {
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  let socket, deadline, cursor
  let disposed = false
  const pending = setTimeout(connect, delayMs)

  function dispose() {
    if (disposed) return
    disposed = true
    clearTimeout(pending)
    clearTimeout(deadline)
    if (socket) {
      socket.onmessage = socket.onerror = socket.onclose = null
      socket.close()
    }
  }
  function fail(reason) {
    if (disposed) return
    dispose()
    disconnected(reason)
  }
  function armDeadline() {
    clearTimeout(deadline)
    // Provider timestamps can repeat for a minute. Only after two distinct
    // seconds is there a closed snapshot and a local heartbeat every 2s.
    const timeout = timeoutMs ?? (quotes ? (cursor ? 10_000 : 180_000) : 5_000)
    deadline = setTimeout(() => fail('timeout'), timeout)
  }
  function connect() {
    if (disposed) return
    armDeadline()
    try { socket = createSocket(url) } catch { return fail() }
    socket.onclose = socket.onerror = () => fail()
    socket.onmessage = ({ data }) => {
      if (disposed) return
      let message
      try { message = JSON.parse(data) } catch { return fail() }
      if (quotes && (message?.type === 'error' || message?.type === 'stream-down')) {
        const codes = ['unconfigured', 'subscription', 'provider', 'timeout', 'busy']
        const reason = codes.includes(message.code) ? message.code : 'provider'
        // A cold request can finish after the upstream socket fails. The
        // terminal error follows that one bounded response on this connection.
        if (message.type === 'stream-down') return streamDown?.(reason)
        return fail(reason)
      }
      // Minute context can arrive on either side of the live snapshot. It
      // never sets the cursor or extends the deadline for a live heartbeat.
      if (quotes && message?.type === 'minutes') {
        minutes?.(message.data)
        return
      }
      if (quotes && message?.type === 'history-error') {
        historyError?.(message.code === 'rate-limit' ? 'rate-limit' : 'unavailable')
        return
      }
      if (quotes && message?.type === 'quote') {
        // A quote is an immediate display value, never a closed slot, cursor,
        // heartbeat or reason to reset retries. Only a live snapshot can resume it.
        const { price, timestampMs } = message
        if (!Number.isFinite(price) || price <= 0 || !Number.isSafeInteger(timestampMs)
            || timestampMs <= 0 || timestampMs > 8.64e15) return fail()
        quote?.({ price, timestampMs })
        return
      }
      if (!cursor) {
        if (!quotes && message?.type === 'expired') return fail('expired')
        if (message?.type !== 'snapshot' || !message.data || typeof message.data !== 'object') return fail()
        let snapshotData = message.data
        if (quotes && ('encoding' in snapshotData || 'observed' in snapshotData || 'missingCount' in snapshotData)) {
          snapshotData = expandSnapshot(snapshotData)
          if (!snapshotData) return fail('provider')
        }
        const { symbol, seq, epoch } = snapshotData
        cursor = { symbol, seq, epoch }
        if (snapshot(snapshotData) === false) return dispose()
        if (!disposed) armDeadline()
      } else if (message?.type === 'event' && message.data) {
        // The chart validates cursor continuity and payload atomically. Its
        // onResync callback disposes this handle on any rejected mutation.
        event(message.data)
        cursor.seq = Math.max(cursor.seq, message.data.seq)
      } else if (message?.type === 'heartbeat' && message.symbol === cursor.symbol
          && message.epoch === cursor.epoch && Number.isSafeInteger(message.seq)
          && message.seq <= cursor.seq) {
        armDeadline()
      } else fail()
    }
  }
  return dispose
}

export function streamConnection(series, {
  session, setSeries, accepted, rejected, exhausted, expired, feed = openFeed, quote, failure,
  history, historyError, streamDown,
}) {
  let dispose = () => {}
  let retries = 0
  let closed = false
  let paused = false
  let established = false
  let current
  function connect(delayMs) {
    if (closed) return
    dispose()
    const input = current = setSeries(series)
    dispose = feed(series, {
      session, delayMs, create: !established, quote, historyError, streamDown,
      minutes(data) {
        if (closed || current !== input || paused) return
        if (input.setMinutes(data)) history?.(data.stale)
        else historyError?.('unavailable')
      },
      snapshot(data) {
        if (!input.setHistory(data)) {
          rejected()
          return false
        }
        established = true
        retries = 0
        accepted(data.fromMs)
        return true
      },
      event: data => input.push(data),
      disconnected(reason) {
        // Invalidate the chart handle and keep its stale pin. Automatic
        // retries cannot recover an evicted session or a rejected subscription.
        if (reason === 'expired') closed = true
        if (reason === 'subscription' || reason === 'unconfigured') paused = true
        failure?.(reason, paused)
        input.disconnected()
        if (reason === 'expired') expired()
      },
    })
  }
  return {
    start() {
      paused = false
      retries = 0
      connect(0)
    },
    pause() { paused = true },
    disconnect() {
      paused = true
      dispose()
      current?.disconnected()
    },
    resync() {
      if (closed) return
      dispose()
      if (paused) return
      if (retries === 5) return exhausted()
      connect(500 * 2 ** retries++ + Math.random() * 250)
    },
    destroy() {
      if (closed) return
      closed = true
      dispose()
    },
  }
}

export { streamConnection as replayConnection }
