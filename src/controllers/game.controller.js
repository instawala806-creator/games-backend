import { getPlayableGame, getPlayableSlot, listGames, publicRouletteConfig, publicSlotConfig } from '../services/gameConfig.service.js'
import { getRouletteState, playRouletteRound } from '../services/roulette.service.js'
import { getSlotState, playSlotRound } from '../services/slot.service.js'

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
