import { SECOND } from '../fixtures/minutes.mjs'
import { createReplay } from '../server/replay.mjs'

// A static deployment has no provider relay or credentials.
export const provider = null

export function createReplaySession() {
  const replay = createReplay({ epoch: crypto.randomUUID() })
  let peer
  let partial = false
  // As on the local server, the simulation continues during a forced drop.
  const timer = setInterval(() => {
    const data = replay.advance()
    peer?.event(data)
  }, SECOND)

  return {
    feed(series, listener) {
      const pending = setTimeout(() => {
        const data = replay.snapshot()
        if (partial) {
          // Exercise the same rejected overlap and full retry as the relay.
          partial = false
          data.slots = data.slots.slice(-10)
          data.fromMs = data.slots[0].startMs
        }
        if (listener.snapshot(data)) peer = listener
      }, listener.delayMs)
      return () => {
        clearTimeout(pending)
        if (peer === listener) peer = undefined
      }
    },
    request(action) {
      if (action === 'drop') {
        partial = true
        const previous = peer
        peer = undefined
        previous?.disconnected()
      } else if (action === 'revise') {
        const data = replay.revise()
        peer?.event(data)
      }
    },
    end() {
      clearInterval(timer)
    },
  }
}
