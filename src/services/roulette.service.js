import { User } from '../models/User.js'
import { GameRound } from '../models/GameRound.js'
import { Transaction } from '../models/Transaction.js'
import { normaliseBets, spinRoulette } from '../games/roulette/engine.js'
import { secureRandomInt } from './rng.service.js'
import { getPlayableGame } from './gameConfig.service.js'
import { withOptionalTransaction } from '../config/db.js'
import { AppError, badRequest, conflict, forbidden } from '../utils/AppError.js'
import { emitBalance, publishWin } from '../realtime/index.js'
import { LIVE_FEED_MIN_MULTIPLIER } from './slot.service.js'

const RECENT_RESULTS = 100

/**
 * Plays one roulette round. The client sends only its bets (spot key + coins)
 * and a unique requestId; the winning number is drawn here with a CSPRNG and
 * the balance changes in one atomic, conditional update.
 */
export async function playRouletteRound(userId, { bets: rawBets, requestId }, gameId = 'roulette') {
  const existing = await GameRound.findOne({ user: userId, requestId }).lean()
  if (existing) {
    if (existing.gameId !== gameId) throw conflict('DUPLICATE_REQUEST', 'This request id was already used.')
    return formatRound(existing, existing.balanceAfter, true)
  }

  const { game, settings } = await getPlayableGame(gameId, 'roulette')
  if (!game.enabled) throw new AppError(403, 'GAME_DISABLED', 'This game is currently closed.')

  const checked = normaliseBets(rawBets, settings)
  if (checked.error) throw Object.assign(badRequest(checked.error.code, checked.error.message), checked.error.key && { details: { key: checked.error.key } })
  const { bets, total: cost } = checked

  const user = await User.findById(userId).select('username balance spinSeq status').lean()
  if (!user) throw forbidden()
  if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.')
  if (user.balance < cost) throw new AppError(400, 'INSUFFICIENT_BALANCE', 'Not enough coins for these bets.')

  const result = spinRoulette(bets, secureRandomInt)
  const delta = result.totalWin - cost

  const outcome = await withOptionalTransaction(async (session) => {
    const updated = await User.findOneAndUpdate(
      { _id: userId, spinSeq: user.spinSeq, status: 'active', balance: { $gte: cost } },
      { $inc: { balance: delta, spinSeq: 1 } },
      { new: true, projection: { balance: 1 }, session },
    ).lean()
    if (!updated) throw conflict('SPIN_IN_PROGRESS', 'Another round is still settling. Please try again.')

    const [round] = await GameRound.create(
      [
        {
          user: userId,
          gameId: game.gameId,
          requestId,
          configVersion: game.version,
          stake: cost,
          cost,
          win: result.totalWin,
          outcome: { number: result.number, color: result.color, bets: result.bets },
          balanceBefore: updated.balance - delta,
          balanceAfter: updated.balance,
        },
      ],
      { session },
    )
    const ledger = [
      { user: userId, type: 'bet', amount: -cost, balanceAfter: updated.balance - result.totalWin, gameId: game.gameId, round: round._id },
    ]
    if (result.totalWin > 0) {
      ledger.push({ user: userId, type: 'win', amount: result.totalWin, balanceAfter: updated.balance, gameId: game.gameId, round: round._id })
    }
    await Transaction.insertMany(ledger, { session })
    return formatRound(round.toObject(), updated.balance, false)
  })

  emitBalance(userId.toString(), outcome.balance)
  if (result.totalWin >= cost * LIVE_FEED_MIN_MULTIPLIER && result.totalWin > 0) {
    publishWin({ username: user.username, gameId: game.gameId, gameName: game.name, win: result.totalWin, stake: cost })
  }
  return outcome
}

/** Balance and this player's recent winning numbers (for the history strip and stats). */
export async function getRouletteState(userId, gameId = 'roulette') {
  const [user, rounds] = await Promise.all([
    User.findById(userId).select('balance').lean(),
    GameRound.find({ user: userId, gameId }, { 'outcome.number': 1, createdAt: 1 }).sort({ createdAt: -1, _id: -1 }).limit(RECENT_RESULTS).lean(),
  ])
  return { balance: user?.balance ?? 0, recent: rounds.map((r) => r.outcome.number) }
}

function formatRound(round, balance, replayed) {
  return {
    round: {
      id: round._id.toString(),
      number: round.outcome.number,
      color: round.outcome.color,
      bets: round.outcome.bets,
      stake: round.stake,
      win: round.win,
      createdAt: round.createdAt,
    },
    balance,
    replayed,
  }
}
