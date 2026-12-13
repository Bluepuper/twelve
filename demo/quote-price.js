const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const reelDigit = position => (position % 10 + 10) % 10

export function mountQuotePrice(price, signal) {
  const doc = price.ownerDocument
  const motion = matchMedia('(prefers-reduced-motion: reduce)')
  const currency = doc.createTextNode('')
  const columns = []
  const rolls = new Map()
  let lastValue, lastText
  price.textContent = '—'

  function makeColumn(character) {
    if (character === ',' || character === '.') return doc.createTextNode(character)
    const slot = doc.createElement('span')
    slot.className = 'quote-digit'
    slot.textContent = character
    return slot
  }

  function stop(slot) {
    const roll = rolls.get(slot)
    if (!roll) return
    roll.animation.onfinish = null
    roll.animation.cancel()
    roll.view.remove()
    rolls.delete(slot)
  }

  function settle() {
    for (const slot of rolls.keys()) stop(slot)
  }

  function animate(slot, start, digit, rising, delay) {
    // Wrap toward the next copy of the target digit in the price's direction.
    const turns = (start - digit) / 10
    const end = digit + 10 * (rising ? Math.ceil(turns) : Math.floor(turns))
    if (end === start) return
    const top = Math.ceil(Math.max(start, end))
    const bottom = Math.floor(Math.min(start, end))
    const view = doc.createElement('span')
    view.className = 'quote-digit-window'
    view.setAttribute('aria-hidden', 'true')
    const clip = doc.createElement('span')
    clip.className = 'quote-digit-clip'
    const reel = doc.createElement('span')
    reel.className = 'quote-digit-reel'
    const rows = []
    for (let i = top; i >= bottom; i--) rows.push(reelDigit(i))
    // Generated glyphs keep the reel out of copied text and DOM text queries.
    reel.dataset.digits = rows.join('\n')
    clip.append(reel)
    view.append(clip)
    slot.append(view)
    const transform = position => ({ transform: `translateY(${(position - top) / rows.length * 100}%)` })
    const animation = reel.animate([transform(start), transform(end)], {
      delay, duration: 275 + 15 * Math.abs(end - start), easing: 'cubic-bezier(.24, .52, .24, 1)', fill: 'both',
    })
    rolls.set(slot, { animation, view, start, end })
    animation.onfinish = () => stop(slot)
  }

  motion.addEventListener('change', () => {
    if (motion.matches) settle()
  }, { signal })
  signal.addEventListener('abort', () => {
    settle()
    price.textContent = ''
  }, { once: true })

  return value => {
    if (value === undefined) {
      settle()
      columns.length = 0
      lastText = lastValue = undefined
      price.textContent = '—'
      return
    }
    const text = usd.format(value)
    if (text === lastText) return
    const [symbol, ...characters] = text
    if (lastText === undefined) {
      currency.data = symbol
      price.replaceChildren(currency)
    }

    // Right-align the columns by place value, including when a leading group changes.
    const added = characters.length - columns.length
    if (added > 0) {
      const leading = characters.slice(0, added).map(makeColumn)
      columns.unshift(...leading)
      currency.after(...leading)
    } else if (added < 0) {
      for (const column of columns.splice(0, -added)) {
        stop(column)
        column.remove()
      }
    }

    const rising = value > lastValue
    let delay = 0
    for (let i = characters.length - 1; i >= 0; i--) {
      const slot = columns[i]
      const digit = characters[i]
      if (slot.textContent === digit) continue
      const roll = rolls.get(slot)
      let position = Number(slot.textContent)
      if (roll) {
        // Resume from the visible position if a newer quote arrives mid-roll.
        const progress = roll.animation.effect.getComputedTiming().progress ?? 0
        position = reelDigit(roll.start + (roll.end - roll.start) * progress)
        stop(slot)
      }
      slot.firstChild.data = digit
      if (!motion.matches) animate(slot, position, Number(digit), rising, roll ? 0 : delay)
      delay = Math.min(delay + 18, 72)
    }
    lastText = text
    lastValue = value
  }
}
