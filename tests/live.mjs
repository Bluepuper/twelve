// Explicit opt-in only. Open a single local consumer of the same upstream
// and browser adapter as the demo. Never log exceptions, events or prices.
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ChartState } from '../dist/core/index.js'
import { openQuotes, QUOTES } from '../demo/reference-feed.js'
import { readApiKey } from '../server/credentials.mjs'
import { startServer } from '../server/server.mjs'

export async function checkStream(origin, counts = {}) {
  counts.messages = counts.timestamps = counts.changesWithinTimestamp = 0
  const result = Promise.withResolvers()
  const finish = result.resolve
  const chart = new ChartState({ timeframeMs: 60_000, onResync: () => finish('invalid') })
  const input = chart.setSeries(QUOTES)
  // Two timestamp changes are required to verify a live snapshot AND push.
  // A valid BTC/USD subscription may repeat its timestamp for a minute.
  const timeout = setTimeout(() => finish('timeout'), 160_000)
  let dispose, latest, closed
  function matchesQuote() {
    return chart.frontierMs === latest?.timestampMs && chart.lastPriceMs === closed?.timestampMs
      && chart.lastPrice === closed?.price
  }
  try {
    dispose = openQuotes(QUOTES, {
      origin, socket: url => new WebSocket(url, { headers: { Origin: origin } }),
      quote(next) {
        counts.messages++
        if (!latest || next.timestampMs > latest.timestampMs) {
          counts.timestamps++
          closed = latest
        } else if (next.price !== latest.price) counts.changesWithinTimestamp++
        latest = next
      },
      snapshot(data) {
        if (!input.setHistory(data) || !matchesQuote()) {
          finish('invalid')
          return false
        }
      },
      event(data) {
        const before = chart.frontierMs
        input.push(data)
        if (before !== null && chart.frontierMs > before) {
          finish(counts.timestamps >= 3 && matchesQuote() ? 'ok' : 'invalid')
        }
      },
      disconnected(code) {
        finish(code === 'subscription' || code === 'timeout' ? code : 'provider')
      },
    })
    return await result.promise
  } finally {
    clearTimeout(timeout)
    dispose?.()
    chart.destroy()
  }
}

async function run(counts) {
  const apiKey = readApiKey()
  if (!apiKey) return 'missing'
  // Exercise just the subscription here. The browser check measures REST
  // and the stream together, so this run needn't consume a second REST credit.
  const server = await startServer({ port: 0, apiKey, fetchHistory: null })
  try { return await checkStream(server.origin, counts) }
  finally { await server.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const counts = {}
  const result = await run(counts).catch(() => 'provider')
  if (counts.messages !== undefined) {
    console.log(counts.messages + ' quote messages · ' + counts.timestamps + ' distinct provider timestamps · '
      + counts.changesWithinTimestamp + ' price changes within a timestamp at cent precision')
  }
  if (result === 'ok') {
    console.log('PASS · Twelve Data BTC/USD · subscription, closed-second snapshot and advancing chart update')
  } else {
    const reason = {
      missing: 'No usable key. Run npm run setup:key or set TWELVE_DATA_API_KEY.',
      provider: 'Connection failed. Check network, credentials and concurrent WebSocket usage.',
      subscription: 'Subscription rejected. Check access to BTC/USD and available WebSocket credits.',
      timeout: 'Timed out waiting for new BTC/USD quotes.',
      invalid: 'The chart did not accept the observed quote history and update.',
    }
    console.error('FAIL · Twelve Data · ' + reason[result])
    process.exitCode = 1
  }
}
