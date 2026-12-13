import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { validKey } from './key-format.mjs'

export { validKey }

export const keyFile = new URL('../.env.local', import.meta.url)

// Only the local server and live test entry points call this. Importing the server
// or running offline checks must never load a developer's credentials.
export function readApiKey(env = process.env, file = keyFile) {
  const override = env.TWELVE_DATA_API_KEY
  if (override !== undefined) return validKey(override) ? override : undefined
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65_536 ||
          stat.uid !== process.getuid() || (stat.mode & 0o077)) return
      const value = parseEnv(readFileSync(fd, 'utf8')).TWELVE_DATA_API_KEY
      if (validKey(value)) return value
    } finally {
      closeSync(fd)
    }
  } catch {
    // Missing, inaccessible or invalid local configuration disables provider access.
    return undefined
  }
}
