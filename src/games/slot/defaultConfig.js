// Default "Starlit Sevens" configuration. Seeded into MongoDB on first start;
// after that, the database copy is the source of truth (admins edit it there).
// Check any change with:  npm run sim:slot   (tuned to ~96% RTP)

export const SYMBOLS = ['cherry', 'lemon', 'grape', 'bell', 'seven', 'wild', 'diamond']

// How many times each symbol appears on each of the 5 reel strips.
// Reel 1 carries no wild, so wild-only lines always start on a real symbol.
const BASE = { cherry: 10, lemon: 10, grape: 8, bell: 6, seven: 3, wild: 1, diamond: 1 }
export const REEL_WEIGHTS = [{ ...BASE, wild: 0 }, BASE, BASE, BASE, BASE]

// Smooth weighted round-robin: spreads each symbol evenly along the strip so
// the same symbol rarely stacks. Deterministic, so strips are reproducible.
export function buildStrip(weights, rotate = 0) {
  const entries = Object.entries(weights).filter(([, w]) => w > 0)
  const total = entries.reduce((s, [, w]) => s + w, 0)
  const current = Object.fromEntries(entries.map(([s]) => [s, 0]))
  const strip = []
  for (let i = 0; i < total; i++) {
    let best = null
    for (const [s, w] of entries) {
      current[s] += w
      if (!best || current[s] > current[best]) best = s
    }
    current[best] -= total
    strip.push(best)
  }
  const k = rotate % strip.length
  return [...strip.slice(k), ...strip.slice(0, k)]
}

export function buildDefaultSlotConfig(weights = REEL_WEIGHTS) {
  return {
    rows: 3,
    symbols: SYMBOLS,
    wild: 'wild',
    reels: weights.map((w, i) => buildStrip(w, i * 7)),
    // Row index (0 = top) on each of the 5 reels.
    paylines: [
      [1, 1, 1, 1, 1],
      [0, 0, 0, 0, 0],
      [2, 2, 2, 2, 2],
      [0, 1, 2, 1, 0],
      [2, 1, 0, 1, 2],
      [0, 0, 1, 2, 2],
      [2, 2, 1, 0, 0],
      [1, 0, 0, 0, 1],
      [1, 2, 2, 2, 1],
      [1, 0, 1, 2, 1],
    ],
    // Multiplier of the line bet for 3, 4 and 5 in a row from the left.
    paytable: {
      cherry: { 3: 5, 4: 20, 5: 50 },
      lemon: { 3: 5, 4: 20, 5: 50 },
      grape: { 3: 10, 4: 30, 5: 80 },
      bell: { 3: 15, 4: 50, 5: 150 },
      seven: { 3: 30, 4: 120, 5: 500 },
      wild: { 3: 50, 4: 200, 5: 1000 },
    },
    // Diamonds pay anywhere, as a multiple of the total bet.
    scatter: { symbol: 'diamond', pays: { 3: 2, 4: 10, 5: 50 } },
    freeSpins: {
      awards: { 3: 10, 4: 15, 5: 25 },
      winMultiplier: 3,
      maxPerSession: 100,
    },
    // Total bet options (coins). Each must divide evenly by the 10 lines.
    bets: [10, 20, 50, 100, 200, 500],
  }
}
