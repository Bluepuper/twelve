// The application owns transport and cancellation. No browser globals are read
// on import, so the same adapter works against the loopback server from Node.
export const QUOTES = { symbol: 'BTC/USD', baseMs: 1000, tickSize: .01 }

export function openQuotes(series, { origin = location.origin, endpoint = '/twelve', ...options }) {
  return subscribe(new URL(endpoint, origin), options)
}

// Older minutes are an independent, user-driven read. They never touch the
// socket cursor, heartbeat deadline or connection retry counter.
export function historyPager({ endpoint = '/twelve', origin = location.origin, request = fetch, notice, loading }) {
  let pending
  let endedAt
  let retryAt = 0

  function cancel() {
    if (!pending) return
    clearTimeout(pending.deadline)
    pending.controller.abort()
    pending = undefined
    loading?.()
    notice('')
  }

  async function load(beforeMs, input, edge = 'left') {
    if (pending) return
    if (beforeMs === endedAt) return notice('No more history available.')
    if (Date.now() < retryAt) return
    const url = new URL(endpoint, origin)
    url.searchParams.set('before', String(beforeMs))
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), 10_000)
    pending = { controller, deadline }
    loading?.(edge)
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
        notice('', retryAt)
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
      if (pending?.controller === controller) {
        pending = undefined
        loading?.()
      }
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
      || (bar.partialStart !== undefined && bar.partialStart !== true)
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
}) {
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
    const timeout = timeoutMs ?? (cursor ? 10_000 : 180_000)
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
      if (message?.type === 'error' || message?.type === 'stream-down') {
        const codes = ['unconfigured', 'subscription', 'provider', 'timeout', 'busy']
        const reason = codes.includes(message.code) ? message.code : 'provider'
        // A cold request can finish after the upstream socket fails. The
        // terminal error follows that one bounded response on this connection.
        if (message.type === 'stream-down') return streamDown?.(reason)
        return fail(reason)
      }
      // Minute context can arrive on either side of the live snapshot. It
      // never sets the cursor or extends the deadline for a live heartbeat.
      if (message?.type === 'minutes') {
        minutes?.(message.data)
        return
      }
      if (message?.type === 'history-error') {
        historyError?.(message.code === 'rate-limit' ? 'rate-limit' : 'unavailable')
        return
      }
      if (message?.type === 'quote') {
        // A quote is an immediate display value, never a closed slot, cursor,
        // heartbeat or reason to reset retries. Only a live snapshot can resume it.
        const { price, timestampMs, receivedMs, pending } = message
        if (!Number.isFinite(price) || price <= 0 || !Number.isSafeInteger(timestampMs)
            || timestampMs <= 0 || timestampMs > 8.64e15 || timestampMs % QUOTES.baseMs !== 0) return fail()
        const preview = { price, timestampMs }
        if (message.partialStart !== undefined) {
          if (message.partialStart !== true) return fail()
          preview.partialStart = true
        }
        if (receivedMs !== undefined) {
          if (!Number.isSafeInteger(receivedMs) || receivedMs <= 0 || receivedMs > 8.64e15) return fail()
          preview.receivedMs = receivedMs
        }
        if (message.cached !== undefined) {
          if (message.cached !== true || receivedMs === undefined) return fail()
          preview.cached = true
        }
        // A warm viewer can join halfway through the provider's open slot.
        // Its aggregate is for the preview only. It has no arrival history.
        if (pending !== undefined) {
          if (!pending || typeof pending !== 'object' || Array.isArray(pending)) return fail()
          const { startMs, open, high, low, close, volume } = pending
          if (startMs !== timestampMs || close !== price || !Number.isSafeInteger(volume) || volume < 1
            || ![open, high, low].every(n => Number.isFinite(n) && n > 0)
            || low > Math.min(open, close) || high < Math.max(open, close)) return fail()
          preview.pending = { startMs, open, high, low, close, volume }
        }
        quote?.(preview)
        return
      }
      if (!cursor) {
        if (message?.type !== 'snapshot' || !message.data || typeof message.data !== 'object') return fail()
        let snapshotData = message.data
        if ('encoding' in snapshotData || 'observed' in snapshotData || 'missingCount' in snapshotData) {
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
  endpoint, setSeries, accepted, rejected, exhausted, feed = openQuotes, quote, failure,
  history, historyError, streamDown,
}) {
  let retries = 0
  let closed = false
  let paused = false
  let current

  function dispose() {
    const attempt = current
    current = undefined
    attempt?.dispose?.()
  }

  function connect(delayMs) {
    if (closed) return
    dispose()
    if (closed || paused || current) return
    // Chart callbacks can replace or destroy this attempt synchronously,
    // even while setSeries is still returning its input handle.
    const attempt = current = {}
    const active = () => current === attempt && !paused
    const guard = callback => value => active() && callback?.(value)
    const input = attempt.input = setSeries(series)
    if (!active()) return
    attempt.dispose = feed(series, {
      endpoint, delayMs, historyError: guard(historyError), streamDown: guard(streamDown),
      quote: guard(quote),
      minutes: guard(data => {
        const applied = input.setMinutes(data)
        if (!active()) return
        if (applied) history?.(data.stale)
        else historyError?.('unavailable')
      }),
      snapshot: guard(data => {
        if (!input.setHistory(data)) {
          // A genuine rejection can already have triggered onResync.
          if (!closed && !paused) rejected()
          return false
        }
        if (!active()) return false
        retries = 0
        accepted(data.fromMs)
        return true
      }),
      event: guard(data => input.push(data)),
      disconnected: guard(reason => {
        // Keep the stale chart and pin. A rejected subscription or missing
        // key requires user intervention before reconnecting.
        if (reason === 'subscription' || reason === 'unconfigured') paused = true
        failure?.(reason, paused)
        input.disconnected()
      }),
    })
    // An injected feed can invoke its callbacks before returning its disposer.
    if (current !== attempt) attempt.dispose()
  }
  return {
    start() {
      paused = false
      retries = 0
      connect(0)
    },
    disconnect() {
      paused = true
      const input = current?.input
      dispose()
      input?.disconnected()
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
