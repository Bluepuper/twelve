import { createServer } from 'node:http'
import { createHistoryPages } from './history.mjs'
import { validKey } from './key-format.mjs'
import { acceptSocket } from './socket.mjs'
import { createStream } from './twelve.mjs'

const path = '/api/twelve'

// Vercel terminates TLS and preserves the requested Host. Browsers omit
// Origin on some same-origin GETs but must supply it on every upgrade.
function sameOrigin(req, upgrade = false) {
  const { host, origin } = req.headers
  return host && (origin === 'https://' + host || (!upgrade && origin === undefined))
}

export function createHostedServer({
  apiKey, openSocket, fetchHistory = openSocket ? undefined : globalThis.fetch, now,
} = {}) {
  const key = validKey(apiKey) ? apiKey : undefined
  // Each warm instance shares the existing viewer limit, subscription,
  // reconnect budget and history cache. HTTP checks never start the feed.
  const stream = createStream(key, openSocket, { fetchHistory, now })
  const pages = createHistoryPages({ apiKey: key, fetchHistory, now })
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const page = req.url.startsWith(path + '?')
    if (req.url !== path && !page) return res.writeHead(404).end()
    if (!sameOrigin(req)) return res.writeHead(403).end()
    if (page) return pages.handle(req, res)
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ twelveData: Boolean(key) }))
  })

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== path || !sameOrigin(req, true) || head.length) return socket.destroy()
    const peer = acceptSocket(req, socket, head, () => {
      clearTimeout(deadline)
      stream.remove(peer)
    })
    if (!peer) return
    // The browser is receive-only. Bound control traffic over the entire
    // connection and reconnect cleanly before the function's 300s cutoff.
    let received = 0
    socket.on('data', chunk => {
      received += chunk.length
      if (received > 64 * 1024) socket.destroy()
    })
    const deadline = setTimeout(() => peer.close(1012), 290_000)
    stream.add(peer)
  })
  server.on('close', stream.close)
  server.on('close', pages.close)
  return server
}
