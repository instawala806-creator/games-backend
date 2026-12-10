// Pure roulette math. The winning number is drawn by the caller's secure RNG.
import { BETS, colorOf } from './rules.js'

/** Merges duplicate keys and checks every bet against the table and the limits. */
export function normaliseBets(rawBets, settings) {
  const merged = new Map()
  for (const { key, amount } of rawBets) {
    const def = BETS.get(key)
    if (!def) return { error: { code: 'INVALID_BET', message: `Unknown bet "${String(key).slice(0, 24)}".` } }
    if (!Number.isInteger(amount) || amount <= 0) return { error: { code: 'INVALID_BET', message: 'Bet amounts must be whole coins.' } }
    merged.set(key, (merged.get(key) ?? 0) + amount)
  }
  if (!merged.size) return { error: { code: 'NO_BETS', message: 'Place at least one bet.' } }
  if (merged.size > settings.maxPositions) {
    return { error: { code: 'TOO_MANY_BETS', message: `You can cover at most ${settings.maxPositions} bet spots.` } }
  }

  let total = 0
  const bets = []
  for (const [key, amount] of merged) {
    const def = BETS.get(key)
    const max = settings.maxBet[def.type]
    if (amount < settings.minChip) {
      return { error: { code: 'BET_TOO_SMALL', message: `The smallest bet on a spot is ${settings.minChip}.` } }
    }
    if (amount > max) {
      return { error: { code: 'BET_LIMIT', message: `The limit for a ${def.type} bet is ${max.toLocaleString('en-US')}.`, key } }
    }
    total += amount
    bets.push({ key, amount })
  }
  if (total < settings.minTotalBet) return { error: { code: 'BET_TOO_SMALL', message: `The minimum total bet is ${settings.minTotalBet}.` } }
  if (total > settings.maxTotalBet) {
    return { error: { code: 'BET_LIMIT', message: `The table limit is ${settings.maxTotalBet.toLocaleString('en-US')} per spin.` } }
  }
  return { bets, total }
}

/** Settles normalised bets against a winning number. */
export function settle(bets, number) {
  let totalWin = 0
  const results = bets.map(({ key, amount }) => {
    const def = BETS.get(key)
    const won = def.numbers.includes(number)
    const win = won ? amount * (def.payout + 1) : 0
    totalWin += win
    return { key, type: def.type, amount, win }
  })
  return { number, color: colorOf(number), bets: results, totalWin }
}

/** Draws a number (0–36) and settles. */
export function spinRoulette(bets, randomInt) {
  return settle(bets, randomInt(37))
}
