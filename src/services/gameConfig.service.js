import { GameConfig } from '../models/GameConfig.js'
import { buildDefaultSlotConfig } from '../games/slot/defaultConfig.js'
import { slotConfigSchema } from '../games/slot/config.schema.js'
import { buildDefaultRouletteConfig } from '../games/roulette/defaultConfig.js'
import { rouletteConfigSchema } from '../games/roulette/config.schema.js'
import { buildDefaultBlackjackConfig } from '../games/blackjack/defaultConfig.js'
import { blackjackConfigSchema } from '../games/blackjack/config.schema.js'

const SCHEMAS = { slot: slotConfigSchema, roulette: rouletteConfigSchema, blackjack: blackjackConfigSchema }
import { AppError, notFound } from '../utils/AppError.js'
import { logger } from '../utils/logger.js'

const DEFAULT_GAMES = [
  { gameId: 'slot', name: 'Starlit Sevens', type: 'slot', enabled: true, status: 'available', settings: buildDefaultSlotConfig() },
  { gameId: 'roulette', name: 'Velvet Wheel', type: 'roulette', enabled: true, status: 'available', settings: buildDefaultRouletteConfig() },
  { gameId: 'blackjack', name: 'Twenty-One Noir', type: 'blackjack', enabled: true, status: 'available', settings: buildDefaultBlackjackConfig() },
]

// Inserts any missing default game. Never overwrites a config an admin edited.
export async function ensureDefaultGames() {
  for (const g of DEFAULT_GAMES) {
    const res = await GameConfig.updateOne({ gameId: g.gameId }, { $setOnInsert: g }, { upsert: true })
    if (res.upsertedCount) logger.info('game.seeded', { gameId: g.gameId })
    // A game that shipped as a "coming soon" placeholder (empty settings) gets
    // its real rules the first time a release provides them.
    else if (Object.keys(g.settings).length) {
      const up = await GameConfig.updateOne(
        { gameId: g.gameId, settings: {} },
        { $set: { settings: g.settings, enabled: g.enabled, status: g.status }, $inc: { version: 1 } },
      )
      if (up.modifiedCount) logger.info('game.launched', { gameId: g.gameId })
    }
  }
  cache.clear()
}

// Short in-memory cache so every spin doesn't re-read the config.
const CACHE_MS = 10_000
const cache = new Map()

export function invalidateGameCache(gameId) {
  if (gameId) cache.delete(gameId)
  else cache.clear()
}

export async function listGames() {
  const games = await GameConfig.find({}, { gameId: 1, name: 1, type: 1, enabled: 1, status: 1 }).sort({ createdAt: 1 }).lean()
  return games.map(({ gameId, name, type, enabled, status }) => ({
    id: gameId,
    name,
    type,
    enabled,
    status: enabled ? status : status === 'available' ? 'maintenance' : status,
  }))
}

export const getPlayableSlot = (gameId = 'slot') => getPlayableGame(gameId, 'slot')

/** Loads a game and its validated settings, or throws if missing or misconfigured. */
export async function getPlayableGame(gameId, type) {
  const hit = cache.get(gameId)
  if (hit && hit.expires > Date.now()) return hit.value

  const doc = await GameConfig.findOne({ gameId, type }).lean()
  if (!doc) throw notFound('Game not found.')
  const parsed = SCHEMAS[type].safeParse(doc.settings)
  if (!parsed.success) {
    logger.error('game.invalid_config', { gameId, issues: parsed.error.issues.slice(0, 5) })
    throw new AppError(503, 'GAME_MISCONFIGURED', 'This game is temporarily unavailable.')
  }
  const value = { game: doc, settings: parsed.data }
  cache.set(gameId, { value, expires: Date.now() + CACHE_MS })
  return value
}

/** The parts of a slot config the client needs to draw the game. Reel strips stay private. */
export function publicSlotConfig({ game, settings }) {
  return {
    id: game.gameId,
    name: game.name,
    enabled: game.enabled,
    version: game.version,
    rows: settings.rows,
    reels: settings.reels.length,
    symbols: settings.symbols,
    wild: settings.wild,
    paylines: settings.paylines,
    paytable: settings.paytable,
    scatter: settings.scatter,
    freeSpins: { awards: settings.freeSpins.awards, winMultiplier: settings.freeSpins.winMultiplier },
    bets: settings.bets,
  }
}

export function publicRouletteConfig({ game, settings }) {
  return {
    id: game.gameId,
    name: game.name,
    enabled: game.enabled,
    version: game.version,
    variant: settings.variant,
    chips: settings.chips,
    minChip: settings.minChip,
    minTotalBet: settings.minTotalBet,
    maxTotalBet: settings.maxTotalBet,
    maxPositions: settings.maxPositions,
    maxBet: settings.maxBet,
  }
}

export function publicBlackjackConfig({ game, settings }) {
  const { perfectPairs, twentyOnePlusThree } = settings.sideBets
  return {
    id: game.gameId,
    name: game.name,
    enabled: game.enabled,
    version: game.version,
    decks: settings.decks,
    dealerHitsSoft17: settings.dealerHitsSoft17,
    blackjackPays: settings.blackjackPays,
    insurance: settings.insurance,
    doubleAfterSplit: settings.doubleAfterSplit,
    maxHands: settings.maxHands,
    resplitAces: settings.resplitAces,
    hitSplitAces: settings.hitSplitAces,
    chips: settings.chips,
    minBet: settings.minBet,
    maxBet: settings.maxBet,
    betStep: settings.betStep,
    sideBets: { perfectPairs, twentyOnePlusThree },
    live: settings.live,
  }
}
