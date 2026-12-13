import { randomUUID } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readApiKey } from './credentials.mjs'
import { createHistoryPages } from './history.mjs'
import { createReplay } from './replay.mjs'
import { acceptSocket } from './socket.mjs'
import { createStream } from './twelve.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const mime = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' }
const sessionPath = /^\/(feed|control)\/([a-zA-Z0-9_-]{1,64})(?:\/(drop|revise|end))?$/

async function serveFile(url, res) {
  const path = url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname
  const scope = path.startsWith('/tests/acceptance/') ? 'tests/acceptance' : path.split('/')[1]
  const type = mime[extname(path)]
  if (type && ['dist', 'demo', 'fixtures', 'tests/acceptance', 'qa'].includes(scope)) {
    const base = resolve(root, scope) + sep
    const file = await realpath(resolve(root, '.' + path)).catch(() => '')
    if (file.startsWith(base)) {
      const bytes = await readFile(file).catch(() => undefined)
      if (bytes) return res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(bytes)
    }
  }
  res.writeHead(404).end()
}

// One private replay per browser mount. Keep it ticking during disconnects.
// Evict abandoned sessions even if a page closes without sending 'end'.
export async function startServer({
  port = 4173, tickMs = 1000, idleMs = 300_000, fromMs, apiKey, openSocket,
  fetchHistory = openSocket ? undefined : globalThis.fetch, now, historyTimeoutMs, historyIdleMs,
} = {}) {
  const sessions = new Map()
  const peers = new Set()
  const server = createServer()
  // Programmatic callers (including regression tests) are offline by default.
  // A substituted socket never enables an external history fetch implicitly.
  const stream = createStream(apiKey, openSocket, { fetchHistory, now, historyTimeoutMs, historyIdleMs })
  const pages = createHistoryPages({ apiKey, fetchHistory, now, timeoutMs: historyTimeoutMs })
  function remove(id) {
    const session = sessions.get(id)
    if (!session) return
    sessions.delete(id)
    clearInterval(session.timer)
    clearTimeout(session.expiry)
    session.peer?.close()
  }

  function requestUrl(req) {
    const host = req.headers.host
    if (![boundHost, 'localhost:' + boundPort].includes(host)) return
    if (req.headers.origin && req.headers.origin !== 'http://' + host) return
    try {
      return new URL(req.url, 'http://' + host)
    } catch { return }
  }

  server.on('request', (req, res) => {
    const url = requestUrl(req)
    if (!url) return res.writeHead(403).end()
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; "
      + "img-src 'self' data:; frame-ancestors 'self'; frame-src 'self'; base-uri 'none'; "
      + "form-action 'none'; connect-src 'self' ws://" + req.headers.host)
    if (req.url.startsWith('/twelve?')) return pages.handle(req, res)
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (url.pathname === '/config') {
        return res.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ twelveData: Boolean(apiKey) }))
      }
      if (url.pathname === '/' || url.pathname === '/demo') {
        return res.writeHead(302, { Location: '/demo/' }).end()
      }
      return void serveFile(url, res)
    }
    const match = url.pathname.match(sessionPath)
    if (req.method !== 'POST' || match?.[1] !== 'control' || !match[3]) return res.writeHead(405).end()
    const [, , id, action] = match
    const session = sessions.get(id)
    if (!session) return res.writeHead(404).end()
    if (action === 'end') remove(id)
    if (action === 'drop') {
      session.partial = true
      session.peer?.close(1012)
    }
    if (action === 'revise') {
      const data = session.replay.revise()
      session.peer?.send({ type: 'event', data })
    }
    res.writeHead(204).end()
  })

  server.on('upgrade', (req, socket, head) => {
    const url = requestUrl(req)
    if (url && req.url === '/twelve') {
      if (req.headers.origin !== 'http://' + req.headers.host) return socket.destroy()
      const peer = acceptSocket(req, socket, head, () => {
        peers.delete(peer)
        stream.remove(peer)
      })
      if (peer) {
        peers.add(peer)
        stream.add(peer)
      }
      return
    }
    const match = url?.pathname.match(sessionPath)
    const symbol = url?.searchParams.get('symbol')
    if (match?.[1] !== 'feed' || match[3] || !/^[A-Z0-9_-]{1,20}$/.test(symbol ?? '')) {
      return socket.destroy()
    }
    const id = match[2]
    let session = sessions.get(id)
    if (session && session.symbol !== symbol) return socket.destroy()
    const create = url.searchParams.get('create') === '1'
    if (!session && create && sessions.size >= 32) {
      const inactive = [...sessions].find(([, state]) => !state.peer)
      if (!inactive) return socket.destroy()
      remove(inactive[0])
    }
    const peer = acceptSocket(req, socket, head, () => {
      peers.delete(peer)
      if (session?.peer !== peer || sessions.get(id) !== session) return
      session.peer = undefined
      session.expiry = setTimeout(() => remove(id), idleMs)
    })
    if (!peer) return
    peers.add(peer)
    // A fresh history is not a valid replacement for an evicted session:
    // it could silently undo a correction at the same provider frontier.
    if (!session && !create) {
      peer.send({ type: 'expired' })
      return peer.close(4001)
    }
    if (!session) {
      const replay = createReplay({ symbol, epoch: randomUUID(), fromMs })
      session = { symbol, replay }
      sessions.set(id, session)
      session.timer = setInterval(() => {
        const data = replay.advance()
        session.peer?.send({ type: 'event', data })
        session.peer?.send({ type: 'heartbeat', ...replay.cursor() })
      }, tickMs)
    }
    clearTimeout(session.expiry)
    session.peer?.close()
    session.peer = peer
    const data = session.replay.snapshot()
    if (session.partial) {
      // Deliberately offer a plausible, but too short, overlap on the first
      // connection after a forced drop. The client must refuse it atomically.
      data.slots = data.slots.slice(-10)
      data.fromMs = data.slots[0].startMs
      session.partial = false
    }
    peer.send({ type: 'snapshot', data })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const boundPort = server.address().port
  const boundHost = '127.0.0.1:' + boundPort
  return {
    origin: 'http://' + boundHost,
    async close() {
      pages.close()
      stream.close()
      for (const id of sessions.keys()) remove(id)
      for (const peer of peers) peer.destroy()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const apiKey = process.argv.includes('--replay') ? undefined : readApiKey()
  const server = await startServer({ port: Number(process.env.PORT ?? 4173), apiKey })
  const mode = apiKey ? 'Twelve Data BTC/USD' : 'Synthetic replay'
  console.log(mode + ' · ' + server.origin + '/demo/')
}
