import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readApiKey } from '../../server/credentials.mjs'

const fake = 'fixture-fake-A123'

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'twelve-key-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const name of ['server/credentials.mjs', 'server/key-format.mjs', 'scripts/configure-key.mjs']) {
    mkdirSync(join(cwd, name.split('/')[0]), { recursive: true })
    copyFileSync(new URL('../../' + name, import.meta.url), join(cwd, name))
  }
  // Exercise readline in a child with simulated terminal controls. Never
  // inherit a real key or run the helper against the developer's project.
  function run(input, terminal = true) {
    const args = terminal ? ['--input-type=module', '-e', `
      process.argv[1] = 'scripts/configure-key.mjs'
      process.stdin.isTTY = process.stderr.isTTY = true
      process.stdin.setRawMode = value => { process.stdin.isRaw = value }
      await import('./scripts/configure-key.mjs')
      process.on('exit', () => { if (process.stdin.isRaw) process.exitCode = 2 })
    `] : ['scripts/configure-key.mjs']
    const result = spawnSync(process.execPath, args, { cwd, env: {}, input, encoding: 'utf8', timeout: 5000 })
    assert.ifError(result.error)
    assert.equal((result.stdout + result.stderr).includes(fake), false)
    return result.status
  }
  return { cwd, file: join(cwd, '.env.local'), run }
}

test('hidden setup creates a private file once, with environment precedence', t => {
  const { file, run } = fixture(t)
  assert.equal(run(fake + '\r'), 0)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readApiKey({}, file), fake)
  assert.equal(readApiKey({ TWELVE_DATA_API_KEY: 'override' }, file), 'override')
  assert.equal(readApiKey({ TWELVE_DATA_API_KEY: 'bad\nvalue' }, file), undefined)
  assert.equal(run('other\r'), 1)
  assert.equal(readFileSync(file, 'utf8'), 'TWELVE_DATA_API_KEY=' + fake + '\n')
})

test('cancel, invalid input and redirected stdin leave no file', t => {
  const { file, run } = fixture(t)
  assert.equal(run(fake + '\x03'), 1)
  assert.equal(run(fake + ' invalid\r'), 1)
  assert.equal(run(fake + '\n', false), 1)
  assert.equal(existsSync(file), false)
  assert.equal(readApiKey({}, file), undefined)
})

test('reject symlinks, shared permissions and hard links without changing user data', t => {
  const { cwd, file, run } = fixture(t)
  const target = join(cwd, 'existing')
  const original = 'OTHER=keep\nTWELVE_DATA_API_KEY="' + fake + '"\n'
  writeFileSync(target, original, { mode: 0o600 })
  symlinkSync(target, file)
  assert.equal(run(fake + '\r'), 1)
  assert.equal(readApiKey({}, file), undefined)
  assert.equal(readFileSync(target, 'utf8'), original)
  assert.equal(readApiKey({}, target), fake)
  chmodSync(target, 0o644)
  assert.equal(readApiKey({}, target), undefined)
  chmodSync(target, 0o600)
  linkSync(target, join(cwd, 'linked'))
  assert.equal(readApiKey({}, target), undefined)
})
