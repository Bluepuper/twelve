import { init } from '../dist/chart.js'
import { FOCUS, MINUTE, SERIES, TIE } from '../fixtures/minutes.mjs'
import { replayConnection } from './reference-feed.js'
import { mountQuotes } from './quotes.js'

const element = id => document.getElementById(id)
const host = element('chart')
const status = element('connection')
const notice = element('notice')
const hint = element('hint')
const measure = element('measure-example')
const exampleEnd = FOCUS + MINUTE
const exampleStart = exampleEnd - 50 * MINUTE
const target = element('minute-42')
const tie = element('minute-41')
const revise = element('revise')
const disconnect = element('disconnect')
const reconnect = element('reconnect')
const retry = element('retry')

function mountReplay() {
  const session = crypto.randomUUID()
  const controls = new AbortController()
  const { signal } = controls
  let ready = false
  let offline = false
  let failed = false
  let live = false
  let revised = false
  let partial = false
  let busy = false
  let expired = false
  let tieExpired = false
  let focusExpired = false
  let rangeExpired = false

  function sync() {
    const view = host.querySelector('.wc-chart')?.dataset
    const pinned = view?.pinned === 'true'
    const focus = view?.minute === '10:42'
    const sameSecond = view?.minute === '10:41'
    measure.disabled = !ready || expired || rangeExpired
    target.setAttribute('aria-pressed', String(focus))
    tie.setAttribute('aria-pressed', String(sameSecond))
    target.disabled = !ready || pinned || expired || focusExpired
    tie.disabled = !ready || pinned || expired || tieExpired
    // Keep the user's focus on the action while the correction is in flight and after receipt.
    revise.setAttribute('aria-disabled', String(!ready || revised || busy || expired || focusExpired || (!live && !offline)))
    revise.classList.toggle('applied', revised)
    const label = revised ? 'Revised 10:42:06' : 'Revise 10:42:06'
    const action = revise.querySelector('span')
    if (action.textContent !== label) action.textContent = label
    disconnect.hidden = offline || failed || expired
    disconnect.disabled = !live || busy
    retry.hidden = !failed
    reconnect.hidden = !offline
    reconnect.disabled = busy || live

    // Keep walkthrough hints separate from connection and recovery notices.
    let step = ''
    if (ready) {
      if (sameSecond) step = 'Try 101 and 99 for a same-second tie.'
      else if (revised) step = 'Only the low at 10:42:06 changed.'
      else if (focus && pinned) step = 'Revise one second to see what changes.'
      else if (view?.range !== 'true' && !rangeExpired) step = 'Try the 50m range, then pin 10:42.'
      else if (focus) step = 'Pin 10:42, then revise one second.'
      else step = pinned ? 'Release the candle to select 10:42.' : 'Select 10:42 to try the correction.'
    }
    if (hint.textContent !== step) hint.textContent = step
  }
  function updateRetention(firstMs) {
    if (!rangeExpired && firstMs > exampleStart) {
      rangeExpired = true
      measure.title = 'Reset replay to restore the full 50 minutes'
      sync()
    }
    const lostTie = !tieExpired && firstMs > TIE
    const lostFocus = !focusExpired && firstMs > FOCUS
    if (expired || !(lostTie || lostFocus)) return
    tieExpired ||= lostTie
    focusExpired ||= lostFocus
    notice.textContent = focusExpired
      ? 'The example minutes expired. Reset replay to inspect them again.'
      : '10:41 expired. Reset replay to inspect it again.'
    sync()
  }
  function showStatus(state) {
    live = state === 'live'
    status.dataset.state = state
    status.textContent = ({ loading: 'Loading', stale: offline ? 'Offline' : 'Reconnecting',
      live: 'Live', unverified: 'Unverified' })[state]
    sync()
  }
  function select(start) {
    chart.setTimeframe(MINUTE)
    chart.goLive()
    try { chart.inspect(start, 101, 99) } catch (error) {
      if (!(error instanceof RangeError)) throw error
      notice.textContent = error.message
      return
    }
    notice.textContent = ''
  }
  const connection = replayConnection(SERIES, {
    session,
    setSeries: series => chart.setSeries(series),
    accepted(fromMs) {
      failed = false
      if (!ready) {
        ready = true
        if (fromMs <= FOCUS) select(FOCUS)
      } else if (partial) {
        notice.textContent = 'Partial history rejected. Full history restored.'
        partial = false
      } else notice.textContent = 'Full history restored.'
      updateRetention(fromMs)
      sync()
    },
    rejected() {
      partial = true
      notice.textContent = 'Partial history rejected. Requesting full history…'
    },
    exhausted() {
      failed = true
      status.textContent = 'Stale'
      notice.textContent = 'Replay unavailable after five retries.'
      sync()
    },
    expired() {
      expired = true
      offline = failed = false
      status.textContent = 'Expired'
      notice.textContent = 'Replay session expired. Reset replay to start again.'
      sync()
    },
  })
  const observer = new MutationObserver(sync)
  const chart = init(host, {
    timeframeMs: MINUTE,
    onStatus: ({ state }) => showStatus(state),
    onResync: connection.resync,
    onDraw({ frontierMs }) {
      if (frontierMs !== null) updateRetention(frontierMs - 86_400_000)
    },
    onDestroy() {
      observer.disconnect()
      controls.abort()
      connection.destroy()
      // Best effort on navigation. The server also expires inactive mounts.
      fetch('/control/' + session + '/end', { method: 'POST', keepalive: true }).catch(() => {})
    },
  })
  observer.observe(host, { subtree: true, attributes: true, attributeFilter: ['data-pinned', 'data-minute', 'data-range'] })

  async function request(action) {
    busy = true
    sync()
    try {
      const response = await fetch('/control/' + session + '/' + action, { method: 'POST', signal })
      if (signal.aborted || expired) return
      if (!response.ok) throw new Error('Replay command unavailable')
      if (action === 'revise') {
        revised = true
        notice.textContent = offline ? 'Revised offline. Reconnect to compare.' : ''
      } else notice.textContent = revised ? 'Offline. Reconnect to resume the replay.'
        : 'Offline. Revise the second, then reconnect.'
    } catch {
      if (signal.aborted || expired) return
      notice.textContent = 'Command unavailable. Reconnecting…'
      resume()
    } finally {
      busy = false
      if (!signal.aborted) sync()
    }
  }
  function resume() {
    offline = failed = false
    showStatus(ready ? 'stale' : 'loading')
    connection.start()
  }
  measure.title = 'Measure 09:53 to 10:43 UTC'
  measure.addEventListener('click', () => chart.setRange(exampleStart, exampleEnd), { signal })
  target.addEventListener('click', () => select(FOCUS), { signal })
  tie.addEventListener('click', () => select(TIE), { signal })
  revise.addEventListener('click', () => {
    if (revise.getAttribute('aria-disabled') === 'false') request('revise')
  }, { signal })
  disconnect.addEventListener('click', () => {
    offline = true
    connection.pause()
    request('drop')
  }, { signal })
  reconnect.addEventListener('click', resume, { signal })
  retry.addEventListener('click', resume, { signal })
  notice.textContent = ''
  showStatus('loading')
  connection.start()
  chart.resize()
  return () => chart.destroy()
}

const sources = [element('twelve'), element('replay')]
// A source hash selects a feed. Browsers also focus its matching button on
// initial navigation, even if the user hasn't interacted with the page yet.
window.addEventListener('load', () => {
  const source = sources.find(button => button.matches(':target:focus'))
  if (source && !navigator.userActivation?.hasBeenActive) source.blur()
}, { once: true })
let active
let preferred
let unmount
let loading
function leave() {
  loading?.abort()
  unmount?.()
  unmount = undefined
}

async function navigate(event) {
  const requested = sources.find(button => location.hash === '#' + button.id)
  if (event?.type === 'hashchange' && unmount && active === (requested ?? preferred)) return
  const previous = active
  const pinned = !!host.querySelector('[data-pinned="true"]')
  const measured = !!host.querySelector('[data-range="true"]')
  const restoreFocus = host.contains(document.activeElement)
  leave()
  loading = new AbortController()
  const { signal } = loading
  status.dataset.state = 'loading'
  status.textContent = 'Loading'
  for (const id of ['setup', 'scenario', 'market', 'guide', 'reset', 'fresh', 'pin-change']) {
    element(id).hidden = true
  }
  disconnect.hidden = reconnect.hidden = retry.hidden = true

  let configured
  try {
    const response = await fetch('/config', { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
    if (response.ok) {
      const config = await response.json()
      if (typeof config.twelveData === 'boolean') configured = config.twelveData
    }
  } catch { /* The explicit replay shortcut still works if the check fails. */ }
  if (signal.aborted) return
  preferred = element(configured === false ? 'replay' : 'twelve')
  active = requested ?? preferred
  for (const source of sources) {
    source.classList.toggle('source', source === active)
    source.setAttribute('aria-pressed', String(source === active))
  }
  element('setup-label').hidden = configured !== false || active.id === 'twelve'
  if (restoreFocus) active.focus({ preventScroll: true })
  element('pin-change').hidden = !(pinned || measured) || previous === active
  const cleared = measured && pinned ? 'range and candle pin' : measured ? 'range' : 'candle pin'
  element('pin-change').querySelector('span').textContent = 'Switching sources cleared your ' + cleared + '.'
  document.title = 'Which came first? · ' + active.querySelector('span').textContent
  if (active.id === 'twelve' && !configured) {
    element('setup').hidden = false
    const unavailable = configured === undefined
    status.dataset.state = unavailable ? 'stale' : 'loading'
    status.textContent = unavailable ? 'Unavailable' : 'Setup needed'
    element('setup-message').textContent = unavailable
      ? 'Could not reach the local configuration. Check that the server is running, then try again.'
      : 'The local server needs your test key. Enter it in the terminal only.'
    return
  }
  element('guide').hidden = false
  if (active.id === 'twelve') {
    element('market').hidden = false
    element('resolution').textContent = 'Prices round to cents. Counts reflect quotes received. Trade volume is unavailable.'
    unmount = mountQuotes(element)
  } else {
    element('scenario').hidden = element('reset').hidden = false
    element('resolution').textContent = 'Times mark the start of each observed bar in UTC.'
    unmount = mountReplay()
  }
}

for (const button of sources) {
  button.addEventListener('click', () => {
    if (active === button && (unmount || !element('setup').hidden)) return
    if (location.hash !== '#' + button.id) location.hash = button.id
    else if (active !== button) navigate()
  })
}
element('dismiss').addEventListener('click', () => {
  element('pin-change').hidden = true
  active.focus({ preventScroll: true })
})
element('reset').addEventListener('click', () => {
  leave()
  unmount = mountReplay()
})
element('check').addEventListener('click', navigate)
element('fresh').addEventListener('click', navigate)
window.addEventListener('hashchange', navigate)
window.addEventListener('pagehide', leave)
window.addEventListener('pageshow', event => { if (event.persisted) navigate() })
navigate()
