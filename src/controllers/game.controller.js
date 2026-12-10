import { getPlayableGame, getPlayableSlot, listGames, publicBlackjackConfig, publicRouletteConfig, publicSlotConfig } from '../services/gameConfig.service.js'
import { getRouletteState, playRouletteRound } from '../services/roulette.service.js'
import { getSlotState, playSlotRound } from '../services/slot.service.js'
import { actBlackjack, dealBlackjack, getBlackjackState } from '../services/blackjack.service.js'
import { listLiveTables } from '../services/blackjackLive.service.js'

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
