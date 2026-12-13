import { copyFile, mkdir, rm } from 'node:fs/promises'
import { globSync } from 'node:fs'
import { dirname } from 'node:path'

await rm('public', { recursive: true, force: true })
async function publish(source, target = source) {
  const destination = 'public/' + target
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(source, destination)
}

await publish('demo/hosted.html', 'index.html')
for (const name of ['demo.css', 'hosted.js', 'quotes.js', 'quote-price.js', 'reference-feed.js']) {
  await publish('demo/' + name, name)
}
await publish('dist/chart.css')
for (const file of globSync('src/**/*.ts')) {
  await publish(file.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js'))
}
