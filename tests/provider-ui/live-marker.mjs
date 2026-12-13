export function capturePriceBadge(page) {
  return page.addInitScript(() => {
    const { clearRect, fillText } = CanvasRenderingContext2D.prototype
    CanvasRenderingContext2D.prototype.clearRect = function (...args) {
      if (this.canvas.classList.contains('wc-main')) this.canvas.priceLabels = []
      return clearRect.apply(this, args)
    }
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...args) {
      if (this.canvas.priceLabels && this.fillStyle === '#ffffff' && /^\d+\.\d{2}$/.test(text)) {
        this.canvas.priceLabels.push({ text, x, y })
      }
      return fillText.call(this, text, x, y, ...args)
    }
  })
}

// Canvas text isn't available from the DOM. Record what was sent to draw it,
// then inspect the raster for the badge, dashed line, and the candle at its price.
export const renderedPriceMarker = (canvas, candleX) => canvas.evaluate((el, candleX) => {
  const labels = el.priceLabels
  if (labels?.length !== 1) return { labels }
  const [{ text, x, y }] = labels
  const { width, height } = el
  const bounds = el.getBoundingClientRect()
  const dx = width / bounds.width
  const dy = height / bounds.height
  const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })
  ctx.drawImage(el, 0, 0)
  const { data } = ctx.getImageData(0, 0, width, height)
  const matches = (x, y, color, tolerance = 0) => {
    const i = (Math.round(y) * width + Math.round(x)) * 4
    return data[i + 3] >= 48 && color.every((v, j) => Math.abs(data[i + j] - v) <= tolerance)
  }
  const badge = x > bounds.width - 55 && matches(x * dx, (y + 7) * dy, [36, 47, 67])
  const line = [-1, 0, 1].find(offset => {
    const row = Math.round((y - .5) * dy) + offset
    let dashPixels = 0
    for (let col = 0; col < Math.round(42 * dx); col++) {
      const i = (row * width + col) * 4
      // At DPR 1 the dashed stroke can share a half pixel with the grid.
      // Its blue-grey dashes are still darker than the grid over white.
      const alpha = data[i + 3] / 255
      const red = alpha * data[i] + (1 - alpha) * 255
      if (red <= 210 && (data[i + 2] - data[i]) * alpha >= 10) dashPixels++
    }
    return dashPixels >= 10 * dx && dashPixels <= 28 * dx
  })
  const atCandle = line !== undefined && [-2, -1, 0, 1, 2].some(offset => {
    const p = candleX * dx
    const row = Math.round((y - .5 + offset) * dy) + line
    return matches(p, row, [4, 148, 119]) || matches(p, row, [237, 78, 92])
  })
  return { text, badge, line: line !== undefined, atCandle, y }
}, candleX)
