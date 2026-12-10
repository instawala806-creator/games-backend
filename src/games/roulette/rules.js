// European (single-zero) roulette: the table and every legal bet.
// Pure data, shared shape with the frontend (frontend/src/games/roulette/rules.js).

export const WHEEL_ORDER = [
  0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9, 22, 18, 29, 7, 28, 12, 35, 3, 26,
]
export const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36])
export const colorOf = (n) => (n === 0 ? 'green' : RED.has(n) ? 'red' : 'black')

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i)

// "Pays N to 1": a winning bet returns amount × (N + 1).
export const PAYOUTS = {
  straight: 35,
  split: 17,
  street: 11,
  trio: 11,
  corner: 8,
  basket: 8, // "first four": 0-1-2-3
  line: 5,
  dozen: 2,
  column: 2,
  red: 1,
  black: 1,
  odd: 1,
  even: 1,
  low: 1,
  high: 1,
}

// Bet keys are canonical: inside bets list their numbers in ascending order.
export const insideKey = (type, numbers) => `${type}:${[...numbers].sort((a, b) => a - b).join('-')}`

function buildBets() {
  const bets = new Map()
  const add = (key, type, numbers) => bets.set(key, { key, type, numbers, payout: PAYOUTS[type] })

  for (let n = 0; n <= 36; n++) add(insideKey('straight', [n]), 'straight', [n])
  for (let n = 1; n <= 36; n++) {
    if (n % 3 !== 0) add(insideKey('split', [n, n + 1]), 'split', [n, n + 1]) // same column, next row up
    if (n <= 33) add(insideKey('split', [n, n + 3]), 'split', [n, n + 3]) // same row, next column
  }
  for (const n of [1, 2, 3]) add(insideKey('split', [0, n]), 'split', [0, n])
  for (let n = 1; n <= 34; n += 3) add(insideKey('street', [n, n + 1, n + 2]), 'street', [n, n + 1, n + 2])
  add(insideKey('trio', [0, 1, 2]), 'trio', [0, 1, 2])
  add(insideKey('trio', [0, 2, 3]), 'trio', [0, 2, 3])
  for (let n = 1; n <= 32; n++) if (n % 3 !== 0) add(insideKey('corner', [n, n + 1, n + 3, n + 4]), 'corner', [n, n + 1, n + 3, n + 4])
  add(insideKey('basket', [0, 1, 2, 3]), 'basket', [0, 1, 2, 3])
  for (let n = 1; n <= 31; n += 3) add(insideKey('line', range(n, n + 5)), 'line', range(n, n + 5))

  add('dozen:1', 'dozen', range(1, 12))
  add('dozen:2', 'dozen', range(13, 24))
  add('dozen:3', 'dozen', range(25, 36))
  for (const c of [1, 2, 3]) add(`column:${c}`, 'column', range(1, 36).filter((n) => n % 3 === c % 3))
  add('red', 'red', range(1, 36).filter((n) => RED.has(n)))
  add('black', 'black', range(1, 36).filter((n) => !RED.has(n)))
  add('odd', 'odd', range(1, 36).filter((n) => n % 2 === 1))
  add('even', 'even', range(1, 36).filter((n) => n % 2 === 0))
  add('low', 'low', range(1, 18))
  add('high', 'high', range(19, 36))
  return bets
}

export const BETS = buildBets()
