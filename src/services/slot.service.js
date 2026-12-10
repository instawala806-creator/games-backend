import { User } from '../models/User.js'
import { GameRound } from '../models/GameRound.js'
import { Transaction } from '../models/Transaction.js'
import { spin } from '../games/slot/engine.js'
import { secureRandomInt } from './rng.service.js'
import { getPlayableSlot } from './gameConfig.service.js'
import { withOptionalTransaction } from '../config/db.js'
import { AppError, badRequest, conflict, forbidden } from '../utils/AppError.js'
import { emitBalance, publishWin } from '../realtime/index.js'

// Wins at or above this multiple of the stake appear in everyone's live feed.
export const LIVE_FEED_MIN_MULTIPLIER = 3

const EMPTY_FREE_SPINS = { remaining: 0, bet: 0, totalWin: 0, awardedTotal: 0 }

/**
 * Plays one slot round for a user. The outcome is generated here with a
 * cryptographic RNG; the client only sends the bet it wants and a unique
 * requestId. The balance changes in a single atomic, conditional update.
 */
export async function playSlotRound(userId, { bet, requestId }, gameId = 'slot') {
  // Idempotency: a retried request returns the round it already produced.
  const existing = await GameRound.findOne({ user: userId, requestId }).lean()
  if (existing) {
    if (existing.gameId !== gameId) throw conflict('DUPLICATE_REQUEST', 'This request id was already used.')
    return formatRound(existing, existing.balanceAfter, true)
  }

  const { game, settings } = await getPlayableSlot(gameId)
  if (!game.enabled) throw new AppError(403, 'GAME_DISABLED', 'This game is currently closed.')

  const user = await User.findById(userId).select('username balance spinSeq status slotFreeSpins').lean()
  if (!user) throw forbidden()
  if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.')

  const fs = { ...EMPTY_FREE_SPINS, ...user.slotFreeSpins }
  const isFreeSpin = fs.remaining > 0
  // During free spins the stake is the one locked in when they triggered.
  const stake = isFreeSpin ? fs.bet : bet
  if (!isFreeSpin && !settings.bets.includes(stake)) {
    throw badRequest('INVALID_BET', 'That bet size is not available.')
  }
  const cost = isFreeSpin ? 0 : stake
  if (user.balance < cost) throw new AppError(400, 'INSUFFICIENT_BALANCE', 'Not enough coins for this bet.')

  const result = spin(settings, secureRandomInt, { totalBet: stake, freeSpin: isFreeSpin })

  // Next free-spin state.
  let next = isFreeSpin
    ? { ...fs, remaining: fs.remaining - 1, totalWin: fs.totalWin + result.totalWin }
    : { ...EMPTY_FREE_SPINS }
  let awarded = 0
  if (result.freeSpinsAwarded > 0) {
    awarded = Math.max(0, Math.min(result.freeSpinsAwarded, settings.freeSpins.maxPerSession - next.awardedTotal))
    if (awarded > 0) {
      next = { ...next, bet: stake, remaining: next.remaining + awarded, awardedTotal: next.awardedTotal + awarded }
    }
  }
  const sessionWin = next.totalWin
  const sessionEnded = isFreeSpin && next.remaining === 0
  if (next.remaining === 0) next = { ...EMPTY_FREE_SPINS }

  const delta = result.totalWin - cost

  const outcome = await withOptionalTransaction(async (session) => {
    // Atomic: only succeeds if nobody else changed this user since we read it
    // and the balance still covers the cost.
    const updated = await User.findOneAndUpdate(
      { _id: userId, spinSeq: user.spinSeq, status: 'active', balance: { $gte: cost } },
      { $inc: { balance: delta, spinSeq: 1 }, $set: { slotFreeSpins: next } },
      { new: true, projection: { balance: 1 }, session },
    ).lean()
    if (!updated) throw conflict('SPIN_IN_PROGRESS', 'Another spin is still settling. Please try again.')

    const freeSpinsAfter = {
      remaining: next.remaining,
      bet: next.remaining ? next.bet : 0,
      awarded,
      sessionWin,
      sessionEnded,
    }
    const [round] = await GameRound.create(
      [
        {
          user: userId,
          gameId: game.gameId,
          requestId,
          configVersion: game.version,
          stake,
          cost,
          win: result.totalWin,
          isFreeSpin,
          outcome: {
            stops: result.stops,
            grid: result.grid,
            lineWins: result.lineWins,
            scatter: result.scatter,
            multiplier: result.multiplier,
          },
          freeSpinsAfter,
          balanceBefore: updated.balance - delta,
          balanceAfter: updated.balance,
        },
      ],
      { session },
    )

    const ledger = []
    if (cost > 0) {
      ledger.push({ user: userId, type: 'bet', amount: -cost, balanceAfter: updated.balance - result.totalWin, gameId: game.gameId, round: round._id })
    }
    if (result.totalWin > 0) {
      ledger.push({ user: userId, type: 'win', amount: result.totalWin, balanceAfter: updated.balance, gameId: game.gameId, round: round._id })
    }
    if (ledger.length) await Transaction.insertMany(ledger, { session })

    return formatRound(round.toObject(), updated.balance, false)
  })

  // Real-time side effects, only after the round is safely stored.
  emitBalance(userId.toString(), outcome.balance)
  if (result.totalWin > 0 && result.totalWin >= stake * LIVE_FEED_MIN_MULTIPLIER) {
    publishWin({ username: user.username, gameId: game.gameId, gameName: game.name, win: result.totalWin, stake })
  }
  return outcome
}

/** Current free-spin state, so a reloaded page can resume a bonus round. */
export async function getSlotState(userId) {
  const user = await User.findById(userId).select('balance slotFreeSpins').lean()
  const fs = { ...EMPTY_FREE_SPINS, ...user?.slotFreeSpins }
  return { balance: user?.balance ?? 0, freeSpins: { remaining: fs.remaining, bet: fs.bet, sessionWin: fs.totalWin } }
}

function formatRound(round, balance, replayed) {
  return {
    round: {
      id: round._id.toString(),
      stake: round.stake,
      cost: round.cost,
      win: round.win,
      isFreeSpin: round.isFreeSpin,
      grid: round.outcome.grid,
      lineWins: round.outcome.lineWins,
      scatter: round.outcome.scatter,
      multiplier: round.outcome.multiplier,
      createdAt: round.createdAt,
    },
    freeSpins: round.freeSpinsAfter,
    balance,
    replayed,
  }
}
