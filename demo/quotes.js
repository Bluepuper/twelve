import { formatTimestamp, init } from '../dist/chart.js'
import { mountQuotePrice } from './quote-price.js'
import { historyPager, QUOTES, streamConnection } from './reference-feed.js'

const offsetKey = 'twelve.utcOffsetMinutes'
const checking = 'Checking live BTC/USD availability.'
const coverage = 'Twelve Data · Unverified coverage'

function readUtcOffset() {
  try {
    const stored = localStorage.getItem(offsetKey)
    if (stored === 'local') return stored
    const offset = Number(stored)
    if (String(offset) === stored && Number.isInteger(offset) && offset >= -720 && offset <= 840) return offset
  } catch { /* Storage can be blocked. */ }
  return 0
}

export function mountLiveDemo({ endpoint, configEndpoint = endpoint, onStart, onUnavailable, messages }) {
  const element = id => document.getElementById(id)
  const status = element('connection')
  const notice = element('market-notice')
  const guide = element('guide')
  const retry = element('retry')
  const display = { utcOffsetMinutes: readUtcOffset() }
  let loading
  let session

  function leave() {
    loading?.abort()
    session?.destroy()
    session = undefined
    element('quote-price').textContent = '—'
    element('quote-time').textContent = 'Awaiting a price'
  }

  async function start() {
    leave()
    loading = new AbortController()
    const { signal } = loading
    onStart?.()
    element('market').hidden = guide.hidden = false
    retry.hidden = true
    element('disconnect').hidden = element('reconnect').hidden = element('fresh').hidden = true
    status.dataset.state = 'loading'
    status.textContent = 'Connecting'
    notice.textContent = checking
    element('quote-basis').textContent = coverage
    session = mountQuotes(element, endpoint, messages, display)

    let configured
    try {
      const response = await fetch(configEndpoint, {
        cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      })
      if (response.ok) {
        const value = (await response.json())?.twelveData
        if (typeof value === 'boolean') configured = value
      }
    } catch { /* Configuration could not be checked. */ }

    if (signal.aborted) return
    if (configured) {
      session.connect()
    } else {
      leave()
      guide.hidden = true
      status.dataset.state = 'stale'
      status.textContent = 'Unavailable'
      if (onUnavailable) onUnavailable(configured)
      else {
        notice.textContent = 'Live BTC/USD quotes from Twelve Data are currently unavailable.'
        retry.hidden = false
      }
    }
  }

  retry.addEventListener('click', () => { if (!session) start() })
  element('fresh').addEventListener('click', start)
  window.addEventListener('pagehide', leave)
  window.addEventListener('pageshow', event => { if (event.persisted) start() })
  element('chart-preview')?.remove()
  start()
  return start
}

function mountLatestQuote(element, signal, display) {
  const showPrice = mountQuotePrice(element('quote-price'), signal)
  const time = element('quote-time')
  time.textContent = 'Awaiting a price'
  time.removeAttribute('datetime')
  signal.addEventListener('abort', () => {
    time.textContent = ''
    time.removeAttribute('datetime')
  }, { once: true })
  function refreshTime(quote) {
    time.textContent = quote ? formatTimestamp(quote.timestampMs, display.utcOffsetMinutes) : 'Awaiting a price'
  }
  return {
    refreshTime,
    update(quote) {
      showPrice(quote?.price)
      if (quote) time.dateTime = new Date(quote.timestampMs).toISOString()
      else time.removeAttribute('datetime')
      refreshTime(quote)
    },
  }
}

const problems = {
  unconfigured: 'Live quotes are unavailable.',
  subscription: 'Subscription declined. BTC/USD streaming is unavailable.',
  busy: 'The price feed is busy.',
  timeout: 'The price feed timed out.',
  provider: 'The price feed is unavailable.',
}

function mountQuotes(element, endpoint, overrides, display) {
  const messages = { ...problems, ...overrides }
  const controls = new AbortController()
  const { signal } = controls
  const latestQuote = mountLatestQuote(element, signal, display)
  const basis = element('quote-basis')
  const host = element('chart')
  const historyLoader = host.ownerDocument.createElement('div')
  historyLoader.className = 'history-loader'
  historyLoader.setAttribute('aria-hidden', 'true')
  const status = element('connection')
  const notice = element('market-notice')
  const disconnect = element('disconnect')
  const reconnect = element('reconnect')
  const retry = element('retry')
  const fresh = element('fresh')
  let offline = false
  let stopped = false
  let rejected = false
  let problem = ''
  let receiving = false
  let ready = false
  let hasLiveData = false
  let hasHistory = false
  let staleHistory = false
  let historyProblem = ''
  let pageNotice = ''
  let pageRetryAt
  let exploring = false
  let subMinute = false
  let receiptTime = false
  let lastQuote
  let recovery
  let loadingEdge
  let input
  const pages = historyPager({
    endpoint,
    loading(edge) {
      loadingEdge = edge
      if (edge) historyLoader.dataset.edge = edge
      else historyLoader.classList.remove('is-loading')
    },
    notice(message, retryAt) {
      if (!exploring || (message === pageNotice && retryAt === pageRetryAt)) return
      pageNotice = message
      pageRetryAt = retryAt
      sync()
    },
  })

  function sync() {
    basis.toggleAttribute('data-live-only', subMinute)
    const title = subMinute ? 'Live quotes only' : coverage
    if (basis.textContent !== title) basis.textContent = title
    const times = !receiptTime && hasLiveData && lastQuote?.receivedMs === undefined
      ? 'provider timestamps' : 'server arrival times'
    const secondsCopy = subMinute
      ? 'Candles use ' + times + '. Historical seconds are unavailable, and gaps may occur.'
      : ''
    if (!input) {
      notice.textContent = subMinute ? secondsCopy + ' ' + checking : checking
      return
    }
    disconnect.hidden = offline || stopped
    retry.hidden = !stopped
    reconnect.hidden = !offline
    fresh.hidden = !rejected || offline
    status.dataset.state = offline || stopped || problem ? 'stale' : ready ? 'unverified' : 'loading'
    status.textContent = offline ? 'Offline' : stopped ? 'Stopped' : problem ? 'Reconnecting'
      : ready ? 'Streaming' : receiving ? 'Receiving' : 'Connecting'
    const context = staleHistory ? 'Stale history. ' : historyProblem
    const interruption = offline ? 'Disconnected. Reconnect to resume live quotes.'
      : problem ? problem + (stopped ? '' : ' Retrying…') : ''
    const live = subMinute && (receiptTime || ready || !receiving) ? ''
      : ready ? 'Quotes can share a timestamp. Stripes mark gaps in prices.'
      : receiving ? 'A later provider timestamp closes the first second.'
      : hasHistory ? 'Showing closed minutes while we wait for a live quote.'
      : 'Waiting for the first BTC/USD quote from Twelve Data.'
    const page = pageRetryAt === undefined ? pageNotice
      : 'History rate limited until ' + formatTimestamp(pageRetryAt, display.utcOffsetMinutes) + '.'
    const message = [secondsCopy, (context + (interruption || page || live)).trim()].filter(Boolean).join(' ')
    if (notice.textContent !== message) notice.textContent = message
  }

  const connection = streamConnection(QUOTES, {
    endpoint,
    setSeries(series) {
      input = initialInput ?? chart.setSeries(series)
      initialInput = undefined
      return input
    },
    history(stale) {
      hasHistory = true
      staleHistory = stale
      historyProblem = ''
      sync()
    },
    historyError(reason) {
      if (hasHistory) staleHistory = true
      else historyProblem = reason === 'rate-limit' ? 'History unavailable (rate limit). ' : 'History unavailable. '
      sync()
    },
    streamDown(reason) {
      problem = messages[reason]
      sync()
    },
    quote(value) {
      if (!input.previewQuote(value)) return
      hasLiveData = true
      lastQuote = value
      latestQuote.update(value)
      if (!receiving) {
        receiving = true
        sync()
      }
    },
    accepted() {
      hasLiveData = true
      ready = true
      recovery = undefined
      rejected = false
      problem = ''
      sync()
    },
    rejected() {
      rejected = true
      problem = 'History rejected. Start fresh to clear this chart and any pin.'
      sync()
    },
    failure(reason, terminal) {
      stopped = terminal
      problem = messages[reason] ?? 'Connection interrupted.'
    },
    exhausted() {
      stopped = true
      if (!rejected) problem = 'Connection failed after five retries.'
      sync()
    },
  })
  const chart = init(host, {
    timeframeMs: 60_000,
    quoteStream: true,
    showLevelComparison: false,
    utcOffsetMinutes: display.utcOffsetMinutes,
    onUtcOffsetChange(offset) {
      display.utcOffsetMinutes = offset
      try { localStorage.setItem(offsetKey, String(offset)) } catch { /* The current page still uses the selection. */ }
      latestQuote.refreshTime(lastQuote)
      if (pageRetryAt !== undefined) sync()
    },
    async onHistoryEdge(beforeMs, edge) {
      if (offline || stopped || rejected || (!hasHistory && !historyProblem)) return
      exploring = true
      if (await pages.load(beforeMs, input, edge) === 'loaded' && !hasHistory && !signal.aborted) {
        hasHistory = true
        historyProblem = ''
        sync()
      }
    },
    onDraw({ following, timeframeMs, height, plotWidth, plotHeight, receiptTime: arrivals = false }) {
      const seconds = timeframeMs < 60_000
      if (seconds !== subMinute || arrivals !== receiptTime || (following && exploring)) {
        subMinute = seconds
        receiptTime = arrivals
        exploring = false
        pageNotice = ''
        pageRetryAt = undefined
        sync()
      }
      // The request can still be in flight after the user returns to live prices.
      if (!loadingEdge) return
      historyLoader.classList.toggle('is-loading', exploring && !offline)
      historyLoader.style.width = `${plotWidth}px`
      historyLoader.style.height = `${plotHeight}px`
      historyLoader.style.bottom = `${height - plotHeight}px`
    },
    onResync() {
      pages.cancel()
      // A newly connected relay sends its preview before the snapshot.
      // Discard that preview if the connection fails to recover our data.
      // A first connection can have retained receipts before any snapshot.
      if (ready || (!recovery && lastQuote?.receivedMs !== undefined)) recovery = { quote: lastQuote }
      else if (recovery && receiving) {
        lastQuote = recovery.quote
        latestQuote.update(lastQuote)
      }
      ready = receiving = false
      problem ||= 'Connection interrupted.'
      sync()
      connection.resync()
    },
    onDestroy() {
      basis.removeAttribute('data-live-only')
      basis.textContent = coverage
      pages.cancel()
      controls.abort()
      connection.destroy()
    },
  })
  // Establish the symbol and initial fit now. Only a configured feed may
  // use this handle, and subsequent connections each get a fresh one.
  let initialInput = chart.setSeries(QUOTES)
  host.querySelector('.wc-primary').append(historyLoader)
  function resume() {
    stopped = offline = false
    problem = ''
    connection.start()
    sync()
  }
  function connect() {
    disconnect.addEventListener('click', () => {
      offline = true
      connection.disconnect()
      sync()
    }, { signal })
    reconnect.addEventListener('click', resume, { signal })
    retry.addEventListener('click', resume, { signal })
    resume()
  }
  return { connect, destroy: chart.destroy }
}
