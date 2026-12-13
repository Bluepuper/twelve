import { copyFile, mkdir, rm } from 'node:fs/promises'
import { globSync } from 'node:fs'
import { dirname } from 'node:path'

// Publish only browser assets. The replay generator has no Node or provider
// dependencies. The hosted entry replaces the loopback transport at build time.
await rm('public', { recursive: true, force: true })
async function publish(source, target = source) {
  await mkdir(dirname('public/' + target), { recursive: true })
  await copyFile(source, 'public/' + target)
}

for (const name of ['index.html', 'demo.css', 'main.js', 'reference-feed.js']) {
  await publish('demo/' + name, name)
}
await publish('demo/hosted.js', 'host.js')
await publish('fixtures/minutes.mjs')
await publish('server/replay.mjs')
await publish('dist/chart.css')
for (const file of globSync('src/**/*.ts')) {
  await publish(file.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js'))
}
