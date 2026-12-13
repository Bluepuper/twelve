import { mountQuotes } from './quotes.js'

const endpoint = '/api/twelve'
const element = id => document.getElementById(id)
const status = element('connection')
const notice = element('market-notice')
const activity = element('activity')
const guide = element('guide')
const retry = element('retry')
let loading
let unmount

function leave() {
  loading?.abort()
  unmount?.()
  unmount = undefined
}

async function start() {
  leave()
  loading = new AbortController()
  const { signal } = loading
  activity.hidden = guide.hidden = retry.hidden = true
  element('disconnect').hidden = element('reconnect').hidden = element('fresh').hidden = true
  status.dataset.state = 'loading'
  status.textContent = 'Connecting'
  notice.textContent = 'Checking live BTC/USD availability.'
  element('quote-price').textContent = '—'
  element('quote-time').textContent = 'Awaiting a price'

  let configured = false
  try {
    const response = await fetch(endpoint, {
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    })
    if (response.ok) configured = (await response.json())?.twelveData === true
  } catch { /* All configuration failures share the same visitor-facing state. */ }

  if (signal.aborted) return
  if (configured) {
    activity.hidden = guide.hidden = false
    unmount = mountQuotes(element, { endpoint, hosted: true })
  } else {
    status.dataset.state = 'stale'
    status.textContent = 'Unavailable'
    notice.textContent = 'Live BTC/USD quotes from Twelve Data are currently unavailable.'
    retry.hidden = false
  }
}

retry.addEventListener('click', () => { if (!unmount) start() })
element('fresh').addEventListener('click', start)
window.addEventListener('pagehide', leave)
window.addEventListener('pageshow', event => { if (event.persisted) start() })
start()
