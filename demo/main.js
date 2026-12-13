import { mountLiveDemo } from './quotes.js'

const setup = document.getElementById('setup')
const check = document.getElementById('check')
const status = document.getElementById('connection')
const message = document.getElementById('setup-message')
const market = document.getElementById('market')

const checkConnection = mountLiveDemo({
  endpoint: '/twelve',
  configEndpoint: '/config',
  messages: {
    unconfigured: 'Run npm run setup:key in the terminal, then restart the demo.',
    subscription: 'Subscription declined. Check the API key and BTC/USD streaming access.',
  },
  onAvailable() {
    setup.hidden = true
  },
  onUnavailable(configured) {
    market.hidden = true
    setup.hidden = false
    if (configured === false) {
      status.dataset.state = 'loading'
      status.textContent = 'Setup needed'
      message.textContent = 'The local server needs your Twelve Data API key. Enter it in the terminal only.'
    } else {
      message.textContent = 'Could not reach the local configuration. Check that the server is running, then try again.'
    }
  },
})
check.addEventListener('click', checkConnection)
