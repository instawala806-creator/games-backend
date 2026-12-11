import { getPlayableGame, getPlayableSlot, listGames, publicBlackjackConfig, publicCrashConfig, publicRouletteConfig, publicSlotConfig } from '../services/gameConfig.service.js'
import { getRouletteState, playRouletteRound } from '../services/roulette.service.js'
import { getSlotState, playSlotRound } from '../services/slot.service.js'
import { actBlackjack, dealBlackjack, getBlackjackState } from '../services/blackjack.service.js'
import { listLiveTables } from '../services/blackjackLive.service.js'
import { crashPublicState, myCrashBets, recentCrashRounds, topCrashWins } from '../services/crash.service.js'

export async function getGames(_req, res) {
  res.json({ games: await listGames() })
}

export async function getSlotConfig(_req, res) {
  res.json({ config: publicSlotConfig(await getPlayableSlot('slot')) })
}

export async function getSlotSession(req, res) {
  res.json(await getSlotState(req.user._id))
}

export async function spinSlot(req, res) {
  res.json(await playSlotRound(req.user._id, req.valid.body, 'slot'))
}

export async function getRouletteConfig(_req, res) {
  res.json({ config: publicRouletteConfig(await getPlayableGame('roulette', 'roulette')) })
}

export async function getRouletteSession(req, res) {
  res.json(await getRouletteState(req.user._id))
}

export async function spinRoulette(req, res) {
  res.json(await playRouletteRound(req.user._id, req.valid.body, 'roulette'))
}

export async function getBlackjackConfig(_req, res) {
  res.json({ config: publicBlackjackConfig(await getPlayableGame('blackjack', 'blackjack')) })
}

export async function getBlackjackSession(req, res) {
  res.json(await getBlackjackState(req.user._id))
}

export async function dealBlackjackRound(req, res) {
  res.json(await dealBlackjack(req.user._id, req.valid.body))
}

export async function blackjackAction(req, res) {
  res.json(await actBlackjack(req.user._id, req.valid.body))
}

/** Live tables and how many seats are taken (empty when Socket.io isn't running). */
export function getBlackjackTables(_req, res) {
  res.json({ tables: listLiveTables() })
}

export async function getCrashConfig(_req, res) {
  res.json({ config: publicCrashConfig(await getPlayableGame('crash', 'crash')) })
}

export async function getCrashState(_req, res) {
  res.json({ state: crashPublicState() })
}

/** Settled rounds with their seeds, so anyone can check the results themselves. */
export async function getCrashRounds(req, res) {
  res.json({ rounds: await recentCrashRounds(req.valid?.query?.limit ?? 50) })
}

/** The signed-in player's own recent rounds on this table. */
export async function getCrashMine(req, res) {
  res.json({ bets: await myCrashBets(req.user.id, req.valid?.query?.limit ?? 30) })
}

/** The room's biggest recent payouts, with names masked. */
export async function getCrashTop(req, res) {
  res.json({ wins: await topCrashWins(req.valid?.query?.limit ?? 20) })
}
