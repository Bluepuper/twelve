import { openFeed } from './reference-feed.js'
import { mountQuotes } from './quotes.js'

export const provider = {
  mount: mountQuotes,
  async configured(signal) {
    try {
      const response = await fetch('/config', { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
      if (response.ok) {
        const config = await response.json()
        if (typeof config.twelveData === 'boolean') return config.twelveData
      }
    } catch { /* The explicit replay shortcut still works if the check fails. */ }
  },
}

export function createReplaySession() {
  const session = crypto.randomUUID()
  const url = '/control/' + session + '/'
  return {
    feed(series, options) {
      return openFeed(series, { ...options, session })
    },
    async request(action, signal) {
      const response = await fetch(url + action, { method: 'POST', signal })
      if (!response.ok) throw new Error('Replay command unavailable')
    },
    end() {
      // Best effort on navigation. The server also expires inactive mounts.
      fetch(url + 'end', { method: 'POST', keepalive: true }).catch(() => {})
    },
  }
}
