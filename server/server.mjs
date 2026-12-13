import { readFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readApiKey } from './credentials.mjs'
import { createHistoryPages } from './history.mjs'
import { acceptSocket } from './socket.mjs'
import { createStream } from './twelve.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' }

async function serveFile(url, res) {
  const path = url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname
  const scope = path.split('/')[1]
  const type = mime[extname(path)]
  if (type && (scope === 'dist' || scope === 'demo')) {
    const base = resolve(root, scope) + sep
    const file = await realpath(resolve(root, '.' + path)).catch(() => '')
    if (file.startsWith(base)) {
      const bytes = await readFile(file).catch(() => undefined)
      if (bytes) return res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(bytes)
    }
  }
  res.writeHead(404).end()
}

export async function startServer({
  port = 4173, apiKey, openSocket,
  fetchHistory = openSocket ? undefined : globalThis.fetch, now, historyTimeoutMs, historyIdleMs,
} = {}) {
  const peers = new Set()
  const server = createServer()
  // Programmatic callers (including regression tests) are offline by default.
  // A substituted socket never enables an external history fetch implicitly.
  const stream = createStream(apiKey, openSocket, { fetchHistory, now, historyTimeoutMs, historyIdleMs })
  const pages = createHistoryPages({ apiKey, fetchHistory, now, timeoutMs: historyTimeoutMs })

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
    res.writeHead(405, { Allow: 'GET, HEAD' }).end()
  })

  server.on('upgrade', (req, socket, head) => {
    if (!requestUrl(req) || req.url !== '/twelve' || req.headers.origin !== 'http://' + req.headers.host) {
      return socket.destroy()
    }
    const peer = acceptSocket(req, socket, head, () => {
      peers.delete(peer)
      stream.remove(peer)
    })
    if (peer) {
      peers.add(peer)
      stream.add(peer)
    }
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
      for (const peer of peers) peer.destroy()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length > 2) {
    console.error('Usage: node server/server.mjs')
    process.exitCode = 1
  } else {
    const apiKey = readApiKey()
    const server = await startServer({ port: Number(process.env.PORT ?? 4173), apiKey })
    console.log('Twelve Data BTC/USD · ' + server.origin + '/demo/')
    if (!apiKey) console.log('No usable key. Run npm run setup:key and restart the server.')
  }
}
