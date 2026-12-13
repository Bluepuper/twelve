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
