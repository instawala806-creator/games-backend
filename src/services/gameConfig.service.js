import { GameConfig } from '../models/GameConfig.js'
import { buildDefaultSlotConfig } from '../games/slot/defaultConfig.js'
import { slotConfigSchema } from '../games/slot/config.schema.js'
import { buildDefaultRouletteConfig } from '../games/roulette/defaultConfig.js'
import { rouletteConfigSchema } from '../games/roulette/config.schema.js'
import { buildDefaultBlackjackConfig } from '../games/blackjack/defaultConfig.js'
import { blackjackConfigSchema } from '../games/blackjack/config.schema.js'
import { buildDefaultCrashConfig } from '../games/crash/defaultConfig.js'
import { crashConfigSchema } from '../games/crash/config.schema.js'

const SCHEMAS = { slot: slotConfigSchema, roulette: rouletteConfigSchema, blackjack: blackjackConfigSchema, crash: crashConfigSchema }
import { AppError, notFound } from '../utils/AppError.js'
import { logger } from '../utils/logger.js'

const DEFAULT_GAMES = [
  { gameId: 'slot', name: 'Starlit Sevens', type: 'slot', enabled: true, status: 'available', settings: buildDefaultSlotConfig() },
  { gameId: 'roulette', name: 'Velvet Wheel', type: 'roulette', enabled: true, status: 'available', settings: buildDefaultRouletteConfig() },
  { gameId: 'blackjack', name: 'Twenty-One Noir', type: 'blackjack', enabled: true, status: 'available', settings: buildDefaultBlackjackConfig() },
  { gameId: 'crash', name: 'Brass Ascent', type: 'crash', enabled: true, status: 'available', settings: buildDefaultCrashConfig() },
]

// Inserts any missing default game. Never overwrites a config an admin edited.
/**
 * Every setting this release adds that the stored rules do not have yet,
 * as `settings.a.b` paths. Values an operator has already chosen are never
 * touched: only the gaps are filled.
 */
function missingSettings(defaults, stored, prefix = 'settings') {
  const out = {}
  for (const [k, v] of Object.entries(defaults)) {
    const path = `${prefix}.${k}`
    const have = stored?.[k]
    if (have === undefined || have === null) {
      out[path] = v
    } else if (v && typeof v === 'object' && !Array.isArray(v) && typeof have === 'object' && !Array.isArray(have)) {
      Object.assign(out, missingSettings(v, have, path))
    }
  }
  return out
}

export async function ensureDefaultGames() {
  for (const g of DEFAULT_GAMES) {
    const res = await GameConfig.updateOne({ gameId: g.gameId }, { $setOnInsert: g }, { upsert: true })
    if (res.upsertedCount) {
      logger.info('game.seeded', { gameId: g.gameId })
      continue
    }
    if (!Object.keys(g.settings).length) continue

    // A game that shipped as a "coming soon" placeholder (empty settings) gets
    // its real rules the first time a release provides them.
    const up = await GameConfig.updateOne(
      { gameId: g.gameId, settings: {} },
      { $set: { settings: g.settings, enabled: g.enabled, status: g.status }, $inc: { version: 1 } },
    )
    if (up.modifiedCount) {
      logger.info('game.launched', { gameId: g.gameId })
      continue
    }

    // A release that adds a rule must not strand a table that was set up
    // before it existed: the stored settings would no longer validate and
    // the game would refuse to start. Fill in what is missing, and bump the
    // version, because the rules a round is stamped with have changed.
    const doc = await GameConfig.findOne({ gameId: g.gameId }, { settings: 1 }).lean()
    const fill = missingSettings(g.settings, doc?.settings ?? {})
    const keys = Object.keys(fill)
    if (!keys.length) continue
    await GameConfig.updateOne({ gameId: g.gameId }, { $set: fill, $inc: { version: 1 } })
    logger.info('game.settings_backfilled', { gameId: g.gameId, added: keys })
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

/**
 * Checks a proposed set of rules against the schema the game itself runs
 * on. An operator's edit is refused here, with the offending fields named,
 * rather than being saved and breaking the game at its next boot.
 */
export function validateSettings(type, settings) {
  const schema = SCHEMAS[type]
  if (!schema) throw new AppError(400, 'UNKNOWN_GAME_TYPE', `There are no rules defined for "${type}" games.`)
  const parsed = schema.safeParse(settings)
  if (!parsed.success) {
    const fields = {}
    for (const issue of parsed.error.issues) fields[issue.path.join('.') || '_'] = issue.message
    const err = new AppError(400, 'INVALID_SETTINGS', 'Those rules would stop the game from running.')
    err.fields = fields
    throw err
  }
  return parsed.data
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

/** What the client needs to draw the climb. The seed chain stays on the server. */
export function publicCrashConfig({ game, settings }) {
  return {
    id: game.gameId,
    name: game.name,
    enabled: game.enabled,
    version: game.version,
    houseEdge: settings.houseEdge,
    growthRate: settings.growthRate,
    salt: settings.salt,
    chips: settings.chips,
    minBet: settings.minBet,
    maxBet: settings.maxBet,
    maxProfit: settings.maxProfit,
    maxMultiplier: settings.maxMultiplier,
    maxRoundStake: settings.maxRoundStake,
    maxUserRoundStake: settings.maxUserRoundStake,
    betSlots: settings.betSlots,
    autoCashOut: settings.autoCashOut,
    betSeconds: settings.betSeconds,
    resultSeconds: settings.resultSeconds,
    tickMs: settings.tickMs,
  }
}
