import { createHistory } from './history.mjs'
import { createObservations, readQuote, SYMBOL } from './observations.mjs'

const ENDPOINT = 'wss://ws.twelvedata.com/v1/quotes/price'
const MINUTE = 60_000
const subscribe = JSON.stringify({ action: 'subscribe', params: { symbols: SYMBOL } })
const heartbeat = JSON.stringify({ action: 'heartbeat' })

function reject(peer, code) {
  peer.send({ type: 'error', code })
  peer.close(1011)
}

// One on-demand subscription shared by local viewers. Browser retries open
// a new connection after a failure, so there is no second retry loop here.
export function createStream(apiKey, openSocket = (url, options) => new WebSocket(url, options), {
  fetchHistory, now = Date.now, historyTimeoutMs = 8_000, historyIdleMs = 1_000,
} = {}) {
  const observations = createObservations()
  const history = createHistory({ apiKey, fetchHistory, now, timeoutMs: historyTimeoutMs, idleMs: historyIdleMs })
  const peers = new Map()
  const failing = new Set()
  const attempts = []
  let socket, deadline, progressDeadline, ping, localHeartbeat
  let stalledAtMs
  let hasPreview = false
  let ready = false

  function send(message) {
    for (const peer of peers.keys()) peer.send(message)
  }

  function snapshot() {
    return { type: 'snapshot', data: observations.snapshot({ compact: true }) }
  }

  function stop() {
    clearTimeout(deadline)
    clearTimeout(progressDeadline)
    clearInterval(ping)
    clearInterval(localHeartbeat)
    hasPreview = ready = false
    if (!socket) return
    const previous = socket
    socket = undefined
    previous.onopen = previous.onmessage = previous.onerror = previous.onclose = null
    try { previous.close() } catch { /* Never surface provider exceptions. */ }
  }

  function fail(code) {
    stop()
    const viewers = [...peers]
    peers.clear()
    function finish(peer) {
      history.remove(peer)
      reject(peer, code)
    }
    for (const [peer, pendingHistory] of viewers) {
      if (!pendingHistory) {
        finish(peer)
        continue
      }
      // Signal unavailability now, while giving independent cold history a
      // chance to reach this viewer before the existing reconnect protocol.
      failing.add(peer)
      peer.send({ type: 'stream-down', code })
      void pendingHistory.then(() => {
        if (failing.delete(peer)) finish(peer)
      })
    }
  }

  function priceTimeout() {
    // Keep this frontier across reconnect attempts. A repeated quote may
    // update the preview but cannot restore a timed-out chart or its retries.
    stalledAtMs = observations.latest()?.timestampMs
    fail('timeout')
  }

  function watchPrices() {
    clearTimeout(deadline)
    deadline = setTimeout(priceTimeout, 30_000)
  }

  // The BTC/USD stream can repeat one provider timestamp for a minute
  // while still sending quotes every second. Check both message activity
  // and eventual timestamp progress, without advancing bars on a timer.
  function watchProgress() {
    clearTimeout(progressDeadline)
    progressDeadline = setTimeout(priceTimeout, 130_000)
  }

  function publish(quote) {
    watchPrices()
    const previous = observations.latest()
    // A minute-stamped price received halfway through the first minute
    // cannot establish its open. A viewer joining an active relay, or a
    // reconnect within an already recorded minute, is not a new start.
    if (!hasPreview) {
      const minute = Math.floor(quote.timestampMs / MINUTE) * MINUTE
      if ((!previous || previous.timestampMs < minute)
        && quote.receivedMs >= minute + 1000 && quote.receivedMs < minute + MINUTE) quote.partialStart = true
    }
    const data = observations.push(quote)
    const current = quote === observations.latest()
    if (current || data) {
      // A late quote fills a second only on its first observation. Later
      // corrections and repeated previews change prices, not coverage.
      const newSecond = current ? quote.timestampMs !== previous?.timestampMs : data.slot.volume === 1
      history.observe(quote.timestampMs, newSecond, quote.partialStart)
    }
    if (current) {
      if (!previous || quote.timestampMs > previous.timestampMs) watchProgress()
      if (stalledAtMs !== undefined && quote.timestampMs > stalledAtMs) stalledAtMs = undefined
      const preview = hasPreview ? quote : observations.preview()
      hasPreview = true
      send(preview)
    }
    // On reconnect, wait for a current quote before advertising history.
    // Every subscriber receives one full snapshot before any mutations.
    if (ready && data) send({ type: 'event', data })
    if (!ready && hasPreview && stalledAtMs === undefined && observations.cursor().seq) {
      ready = true
      send(snapshot())
    }
  }

  function connect() {
    // Bound reconnect storms across tabs, including repeated manual reloads.
    const started = now()
    while (attempts.length && attempts[0] <= started - 60_000) attempts.shift()
    if (attempts.length >= 8) return fail('busy')
    attempts.push(started)
    try {
      socket = openSocket(ENDPOINT, { headers: { 'X-TD-APIKEY': apiKey } })
    } catch { return fail('provider') }
    const current = socket
    const early = []
    let subscribed = false
    deadline = setTimeout(() => fail('timeout'), 10_000)

    function write(text) {
      if (socket !== current) return
      try { current.send(text) } catch { fail('provider') }
    }

    current.onopen = () => write(subscribe)
    current.onclose = current.onerror = () => {
      if (socket === current) fail('provider')
    }
    current.onmessage = ({ data }) => {
      if (socket !== current) return
      if (typeof data !== 'string' || data.length > 16_384) return fail('provider')
      let message
      try { message = JSON.parse(data) } catch { return fail('provider') }
      if (message?.event === 'subscribe-status') {
        if (subscribed || message.status !== 'ok' || !Array.isArray(message.success)
            || !message.success.some(s => s?.symbol === SYMBOL) || message.fails?.length) {
          return fail('subscription')
        }
        subscribed = true
        watchPrices()
        watchProgress()
        ping = setInterval(() => write(heartbeat), 10_000)
        localHeartbeat = setInterval(() => {
          if (ready) send({ type: 'heartbeat', ...observations.cursor() })
        }, 2000)
        for (const quote of early) publish(quote)
        early.length = 0
      } else if (message?.event === 'price') {
        // Keep the relay arrival time separate from the provider's clock.
        // A queued quote or a cached preview retains its original arrival.
        const receivedMs = now()
        const quote = readQuote(message, receivedMs)
        if (!quote) return fail('provider')
        quote.receivedMs = receivedMs
        if (subscribed) publish(quote)
        else if (early.length < 32) early.push(quote)
        else fail('provider')
      } else if (!['heartbeat', 'heartbeat-status'].includes(message?.event)
          || (message.status && message.status !== 'ok')) {
        fail('provider')
      }
    }
  }

  function add(peer) {
    if (!apiKey) return reject(peer, 'unconfigured')
    if (peers.size + failing.size >= 8) return reject(peer, 'busy')
    const pendingHistory = history.add(peer)
    peers.set(peer, pendingHistory)
    if (pendingHistory) {
      void pendingHistory.then(() => {
        if (peers.get(peer) === pendingHistory) peers.set(peer, undefined)
      })
    }
    if (!socket) connect()
    else if (hasPreview) {
      peer.send({ ...observations.preview(), cached: true })
      if (ready) peer.send(snapshot())
    }
  }

  function remove(peer) {
    failing.delete(peer)
    history.remove(peer)
    if (peers.delete(peer) && !peers.size) stop()
  }

  return { add, remove, close() { peers.clear(); failing.clear(); history.close(); stop() } }
}
