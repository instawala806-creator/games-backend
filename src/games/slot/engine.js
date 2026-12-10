// Pure slot math. No I/O, no Express, no Mongo: given a config and a random
// source it returns a fully evaluated outcome. Everything that decides money
// lives here and runs on the server only.

/**
 * @param {object} config  validated slot config (see config.schema.js)
 * @param {(max:number)=>number} randomInt  returns an integer in [0, max)
 * @param {{ totalBet:number, freeSpin?:boolean }} opts
 */
export function spin(config, randomInt, { totalBet, freeSpin = false }) {
  const { reels: strips, rows, paylines, paytable, scatter, wild, freeSpins } = config
  const lineBet = totalBet / paylines.length
  const multiplier = freeSpin ? freeSpins.winMultiplier : 1

  // 1. Pick an independent stop for every reel.
  const stops = strips.map((strip) => randomInt(strip.length))

  // 2. Build the visible window: grid[row][reel].
  const grid = Array.from({ length: rows }, (_, r) =>
    strips.map((strip, i) => strip[(stops[i] + r) % strip.length]),
  )

  // 3. Evaluate every payline left-to-right.
  const lineWins = []
  paylines.forEach((line, lineIndex) => {
    const symbols = line.map((row, reel) => grid[row][reel])
    const win = evaluateLine(symbols, paytable, wild, scatter.symbol)
    if (win) {
      const payout = toCoins(win.multiplier * lineBet * multiplier)
      lineWins.push({
        line: lineIndex,
        symbol: win.symbol,
        count: win.count,
        payout,
        positions: line.slice(0, win.count).map((row, reel) => [row, reel]),
      })
    }
  })

  // 4. Scatters pay anywhere and can award free spins.
  const scatterPositions = []
  grid.forEach((row, r) => row.forEach((s, reel) => s === scatter.symbol && scatterPositions.push([r, reel])))
  const scatterCount = scatterPositions.length
  const scatterMult = scatter.pays[scatterCount] ?? 0
  const scatterWin = {
    count: scatterCount,
    payout: toCoins(scatterMult * totalBet * multiplier),
    positions: scatterMult > 0 || freeSpins.awards[scatterCount] ? scatterPositions : [],
  }
  const freeSpinsAwarded = freeSpins.awards[scatterCount] ?? 0

  const totalWin = toCoins(lineWins.reduce((sum, w) => sum + w.payout, 0) + scatterWin.payout)

  return { stops, grid, lineWins, scatter: scatterWin, totalWin, freeSpinsAwarded, multiplier }
}

/**
 * Returns the best win on one line, or null.
 * Wilds substitute for any symbol except the scatter; a line that starts with
 * wilds pays the better of "wilds only" and "wilds as the first real symbol".
 */
export function evaluateLine(symbols, paytable, wild, scatterSymbol) {
  let best = null
  const consider = (symbol, count) => {
    const mult = paytable[symbol]?.[count] ?? 0
    if (mult > 0 && (!best || mult > best.multiplier)) best = { symbol, count, multiplier: mult }
  }

  // Pure-wild run.
  let wildRun = 0
  while (wildRun < symbols.length && symbols[wildRun] === wild) wildRun++
  if (wildRun > 0) consider(wild, wildRun)

  // First real symbol, with wilds substituting.
  const target = symbols.find((s) => s !== wild)
  if (target && target !== scatterSymbol) {
    let count = 0
    while (count < symbols.length && (symbols[count] === target || symbols[count] === wild)) count++
    consider(target, count)
  }
  return best
}

// Coins are whole numbers: any fractional payout from an admin-edited paytable rounds down.
const toCoins = (n) => Math.floor(n + 1e-9)
