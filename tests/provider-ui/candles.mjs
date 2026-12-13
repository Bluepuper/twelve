// Inspect rendered canvas pixels for distinct candle bodies/wicks, using the
// same palette as the chart. The DOM reading alone cannot prove they painted.
export const renderedCandles = canvas => canvas.evaluate(el => {
  const { width, height } = el
  const copy = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })
  copy.drawImage(el, 0, 0)
  const pixels = copy.getImageData(0, 0, width, height).data
  const candles = []
  let body
  for (let x = 0; x < width; x++) {
    let color
    for (let y = 0; y < height && !color; y++) {
      const p = (y * width + x) * 4
      if (pixels[p + 3] !== 255) continue
      if (pixels[p] === 4 && pixels[p + 1] === 148 && pixels[p + 2] === 119) color = 'up'
      if (pixels[p] === 237 && pixels[p + 1] === 78 && pixels[p + 2] === 92) color = 'down'
    }
    if (color && body?.color === color) body.right = x
    else if (color) candles.push(body = { color, left: x, right: x })
    else body = undefined
  }
  const scale = el.getBoundingClientRect().width / width
  return candles.map(({ color, left, right }) => ({ color, x: (left + right + 1) / 2 * scale }))
})

// Sample the bottom marker and diagonal hatch at known UTC candle centers.
export const renderedCoverage = (canvas, centers) => canvas.evaluate((el, centers) => {
  const { width, height } = el.getBoundingClientRect()
  const dx = el.width / width
  const dy = el.height / height
  const bottom = height - 37
  const ctx = new OffscreenCanvas(el.width, el.height).getContext('2d', { willReadFrequently: true })
  ctx.drawImage(el, 0, 0)
  return centers.map(center => {
    const x = Math.round(center * dx)
    const strip = ctx.getImageData(x, Math.round(16 * dy), 1, Math.round(54 * dy)).data
    let background = false
    let stripe = false
    for (let i = 0; i < strip.length; i += 4) {
      const [r, g, b, a] = strip.subarray(i, i + 4)
      if (a !== 255) continue
      if (r === 255 && g === 244 && b === 239) background = true
      // The diagonal stripe blends with the base tint at fractional pixels.
      if (r >= 247 && r <= 253 && g >= 220 && g <= 240 && b >= 208 && b <= 235) stripe = true
    }
    const [r, g, b, a] = ctx.getImageData(x, Math.round((bottom - 2) * dy), 1, 1).data
    let marker = null
    if (a === 255 && r === 189 && g === 115 && b === 11) marker = 'amber'
    if (a === 255 && r === 215 && g === 100 && b === 81) marker = 'red'
    return { hatch: background && stripe, marker }
  })
}, centers)
