import { init } from '../dist/chart.js'
import { mountQuotePrice } from './quote-price.js'
import { historyPager, openQuotes, QUOTES, streamConnection } from './reference-feed.js'

// Keep only 60 counts for the activity display. No prices from this preview
// feed into the chart. The relay sends closed minutes and observations separately.
function activity(element, signal) {
  const showPrice = mountQuotePrice(element('quote-price'), signal)
  const time = element('quote-time')
  const count = element('quote-count')
  const strip = element('quote-strip')
  strip.title = 'Quotes received by this tab each second, over 60 seconds ending at the latest arrival. Repeats count.'
  const counts = new Map()
  let last = 0
  let providerMs = 0
  let frame
  time.textContent = 'Awaiting a price'
  time.removeAttribute('datetime')
  count.textContent = ''
  function draw() {
    frame = undefined
    const { width, height } = strip.getBoundingClientRect()
    if (!width || !height) return
    const dpr = window.devicePixelRatio
    strip.width = Math.round(width * dpr)
    strip.height = Math.round(height * dpr)
    const ctx = strip.getContext('2d')
    ctx.scale(dpr, dpr)
    const step = width / 60
    const max = Math.max(2, ...counts.values())
    let total = 0
    for (let i = 0; i < 60; i++) {
      const received = counts.get(last - 59 + i) ?? 0
      total += received
      const h = received ? Math.max(3, height * received / max) : 2
      ctx.fillStyle = received ? '#2867ed' : '#c8d2e3'
      ctx.beginPath()
      ctx.roundRect((i + .13) * step, height - h, step * .74, h, 1.5)
      ctx.fill()
    }
    count.textContent = total + ' received'
    strip.setAttribute('aria-label', total + ' quote previews received by this tab over ' + counts.size +
      ' distinct seconds in the 60 seconds ending at the last receipt. Provider timestamps may repeat.')
  }
  function schedule() {
    if (!signal.aborted && frame === undefined) frame = requestAnimationFrame(draw)
  }
  const observer = new ResizeObserver(schedule)
  observer.observe(strip)
  window.addEventListener('resize', schedule, { signal })
  signal.addEventListener('abort', () => {
    observer.disconnect()
    if (frame !== undefined) cancelAnimationFrame(frame)
    strip.width = strip.height = 0
    counts.clear()
    count.textContent = time.textContent = ''
    time.removeAttribute('datetime')
    strip.removeAttribute('aria-label')
  }, { once: true })
  schedule()
  return ({ price: value, timestampMs }) => {
    // The preview measures delivery to this page. Only the provider's UTC
    // time can date a price observation or advance the chart.
    last = Math.floor(performance.now() / 1000)
    for (const t of counts.keys()) if (t < last - 59) counts.delete(t)
    counts.set(last, (counts.get(last) ?? 0) + 1)
    if (timestampMs >= providerMs) {
      providerMs = timestampMs
      const stamp = new Date(timestampMs).toISOString()
      showPrice(value)
      time.dateTime = stamp
      time.textContent = stamp.slice(0, 10) + ' · ' + stamp.slice(11, 19) + ' UTC'
    }
    schedule()
  }
}

const problems = {
  unconfigured: 'Run npm run setup:key in the terminal, then restart the demo.',
  subscription: 'Subscription declined. Check the test key and BTC/USD streaming access.',
  busy: 'The price feed is busy.',
  timeout: 'The price feed timed out.',
  provider: 'The price feed is unavailable.',
}

export function mountQuotes(element, { endpoint, hosted = false } = {}) {
  const messages = hosted ? {
    ...problems,
    unconfigured: 'Live quotes are unavailable.',
    subscription: 'Subscription declined. BTC/USD streaming is unavailable.',
  } : problems
  const controls = new AbortController()
  const { signal } = controls
  const update = activity(element, signal)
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
  let hasHistory = false
  let staleHistory = false
  let historyProblem = ''
  let pageNotice = ''
  let exploring = false
  let input
  const pages = historyPager({
    endpoint,
    notice(message) {
      if (!exploring || message === pageNotice) return
      pageNotice = message
      sync()
    },
  })

  function sync() {
    disconnect.hidden = offline || stopped
    disconnect.disabled = false
    retry.hidden = !stopped
    reconnect.hidden = !offline
    reconnect.disabled = false
    fresh.hidden = !rejected || offline
    status.dataset.state = offline || stopped || problem ? 'stale' : ready ? 'unverified' : 'loading'
    status.textContent = offline ? 'Offline' : stopped ? 'Stopped' : problem ? 'Reconnecting'
      : ready ? 'Streaming' : receiving ? 'Receiving' : 'Connecting'
    const context = staleHistory ? 'Stale history. ' : historyProblem
    const live = offline ? 'Disconnected. Reconnect to resume live quotes.'
      : problem ? problem + (stopped ? '' : ' Retrying…')
      : ready ? 'Quotes can share a timestamp. Stripes mark minutes with no prices.'
      : receiving ? 'A later provider timestamp closes the first second.'
      : hasHistory ? 'Showing closed minutes while we wait for a live quote.'
      : 'Waiting for the first BTC/USD quote from Twelve Data.'
    notice.textContent = context + (offline || problem || stopped ? live : pageNotice || live)
  }

  const connection = streamConnection(QUOTES, {
    feed: (series, options) => openQuotes(series, { ...options, endpoint }),
    setSeries(series) {
      input = chart.setSeries(series)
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
      update(value)
      if (!receiving) {
        receiving = true
        sync()
      }
    },
    accepted() {
      ready = true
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
  const chart = init(element('chart'), {
    timeframeMs: 60_000,
    quoteStream: true,
    async onHistoryEdge(beforeMs) {
      if (offline || stopped || rejected || (!hasHistory && !historyProblem)) return
      exploring = true
      if (await pages.load(beforeMs, input) === 'loaded' && !hasHistory && !signal.aborted) {
        hasHistory = true
        historyProblem = ''
        sync()
      }
    },
    onDraw({ following }) {
      if (following && exploring) {
        exploring = false
        pageNotice = ''
        sync()
      }
    },
    onResync() {
      pages.cancel()
      ready = receiving = false
      problem ||= 'Connection interrupted.'
      sync()
      connection.resync()
    },
    onDestroy() {
      pages.cancel()
      controls.abort()
      connection.destroy()
    },
  })
  function resume() {
    stopped = offline = false
    problem = ''
    sync()
    connection.start()
  }
  disconnect.addEventListener('click', () => {
    offline = true
    connection.disconnect()
    sync()
  }, { signal })
  reconnect.addEventListener('click', resume, { signal })
  retry.addEventListener('click', resume, { signal })
  resume()
  return () => chart.destroy()
}
