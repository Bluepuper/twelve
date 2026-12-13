import { lstatSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { keyFile, validKey } from '../server/credentials.mjs'

async function prompt() {
  // Raw mode disables terminal echo. Discard readline's own rendering too.
  const input = createInterface({
    input: process.stdin, terminal: true, historySize: 0,
    output: new Writable({ write(_chunk, _encoding, done) { done() } }),
  })
  try {
    if (!process.stdin.isRaw) throw new Error()
    process.stderr.write('Paste your Twelve Data API key (hidden) and press Return: ')
    return await new Promise(resolve => {
      input.once('line', resolve)
      input.once('SIGINT', () => resolve())
      input.once('close', () => resolve())
    })
  } finally {
    input.close()
    process.stderr.write('\n')
  }
}

function fail(message) {
  console.error(message)
  process.exitCode = 1
}

async function configure() {
  if (!process.stdin.isTTY || !process.stderr.isTTY || process.argv.length !== 2) {
    return fail('Run npm run setup:key in Terminal without arguments. Paste the key only at the prompt.')
  }
  if (lstatSync(keyFile, { throwIfNoEntry: false })) {
    return fail('.env.local already exists. Nothing changed. Set TWELVE_DATA_API_KEY in a private, regular .env.local file (mode 600) using your editor.')
  }
  const key = await prompt()
  if (!key) return fail('Cancelled. No key saved.')
  if (!validKey(key)) return fail('Invalid input. Paste only the API key on one line.')
  // Exclusive creation also rejects symlinks or files added during the prompt.
  writeFileSync(keyFile, 'TWELVE_DATA_API_KEY=' + key + '\n', { mode: 0o600, flag: 'wx' })
  console.log('Saved the key in .env.local. Restart the demo to use it.')
}

configure().catch(() => fail('Could not configure .env.local. Check the file and directory permissions.'))
