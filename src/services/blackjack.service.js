import { User } from '../models/User.js'
import { GameRound } from '../models/GameRound.js'
import { Transaction } from '../models/Transaction.js'
import { BlackjackRound } from '../models/BlackjackRound.js'
import { actionCost, applyAction, newRound, publicView } from '../games/blackjack/engine.js'
import { secureRandomInt } from './rng.service.js'
import { getPlayableGame } from './gameConfig.service.js'
import { withOptionalTransaction } from '../config/db.js'
import { AppError, badRequest, conflict, forbidden, notFound } from '../utils/AppError.js'
import { emitBalance, publishWin } from '../realtime/index.js'
import { LIVE_FEED_MIN_MULTIPLIER } from './slot.service.js'

const RECENT_HANDS = 20

const insufficient = () => new AppError(400, 'INSUFFICIENT_BALANCE', 'Not enough coins for this bet.')

/** Checks the stakes against the table limits. Returns the total cost of the deal. */
function checkStakes({ bet, side = {} }, rules) {
  const step = rules.betStep
  if (!Number.isInteger(bet) || bet < rules.minBet || bet > rules.maxBet || bet % step) {
    throw badRequest('INVALID_BET', `Bets are ${rules.minBet}–${rules.maxBet} coins, in steps of ${step}.`)
  }
  let total = bet
  for (const [key, cfg] of [
    ['pairs', rules.sideBets.perfectPairs],
    ['threes', rules.sideBets.twentyOnePlusThree],
  ]) {
    const amount = side[key] ?? 0
    if (!amount) continue
    if (!cfg.enabled) throw badRequest('SIDE_BET_CLOSED', 'That side bet is closed.')
    if (!Number.isInteger(amount) || amount < rules.minBet || amount > cfg.max || amount % step) {
      throw badRequest('INVALID_SIDE_BET', `Side bets are ${rules.minBet}–${cfg.max} coins, in steps of ${step}.`)
    }
    total += amount
  }
  return total
}

async function activeUser(userId) {
  const user = await User.findById(userId).select('username balance status').lean()
  if (!user) throw forbidden()
  if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.')
  return user
}

/** Takes coins only if the balance covers them. Returns the new balance or null. */
async function debit(userId, amount, session) {
  const doc = await User.findOneAndUpdate(
    { _id: userId, status: 'active', balance: { $gte: amount } },
    { $inc: { balance: -amount } },
    { new: true, projection: { balance: 1 }, session },
  ).lean()
  return doc?.balance ?? null
}

async function credit(userId, amount, session) {
  const doc = await User.findOneAndUpdate({ _id: userId }, { $inc: { balance: amount } }, { new: true, projection: { balance: 1 }, session }).lean()
  return doc.balance
}

/** Pays out a finished round and files its permanent record. */
async function settleRound(doc, user, state, session) {
  let balance = (await User.findById(doc.user, { balance: 1 }, { session }).lean()).balance
  const [round] = await GameRound.create(
    [
      {
        user: doc.user,
        gameId: doc.gameId,
        requestId: doc.requestId,
        configVersion: doc.configVersion,
        stake: state.hands.reduce((t, h) => t + h.bet, 0),
        cost: state.wagered,
        win: state.returned,
        outcome: summary(state),
        balanceBefore: balance + state.wagered,
        balanceAfter: balance + state.returned,
      },
    ],
    { session },
  )
  if (state.returned > 0) {
    balance = await credit(doc.user, state.returned, session)
    await Transaction.create([{ user: doc.user, type: 'win', amount: state.returned, balanceAfter: balance, gameId: doc.gameId, round: round._id }], { session })
  }
  await BlackjackRound.updateOne({ _id: doc._id }, { $set: { gameRound: round._id, settledAt: new Date() } }, { session })
  return balance
}

/** The compact record kept with the round history and shown in "recent hands". */
function summary(state) {
  const view = publicView(state, { sideBets: {} })
  const net = state.returned - state.wagered
  const outcomes = state.hands.map((h) => h.outcome)
  const result = outcomes.includes('blackjack') ? 'blackjack' : net > 0 ? 'win' : net < 0 ? 'lose' : 'push'
  return { result, net, dealer: view.dealer.cards, dealerTotal: view.dealer.total, hands: view.hands.map((h) => ({ cards: h.cards, total: h.total, outcome: h.outcome, bet: h.bet })), side: state.side, insurance: state.insurance }
}

function view(doc, balance, replayed = false) {
  return { round: { id: doc._id.toString(), seq: doc.seq, ...publicView(doc.state, doc.rules) }, balance, replayed }
}

function afterMoney(userId, user, balance, state, gameName) {
  emitBalance(userId.toString(), balance)
  if (state.phase === 'settled' && state.returned >= state.wagered * LIVE_FEED_MIN_MULTIPLIER && state.returned > 0) {
    publishWin({ username: user.username, gameId: 'blackjack', gameName, win: state.returned, stake: state.wagered })
  }
}

/** Starts a round: takes the bets, shuffles a fresh shoe and deals. */
export async function dealBlackjack(userId, { bet, side, requestId }, gameId = 'blackjack') {
  const existing = await BlackjackRound.findOne({ user: userId, requestId }).lean()
  if (existing) return view(existing, (await User.findById(userId, { balance: 1 }).lean()).balance, true)
  if (await GameRound.exists({ user: userId, requestId })) throw conflict('DUPLICATE_REQUEST', 'This request id was already used.')

  const { game, settings: rules } = await getPlayableGame(gameId, 'blackjack')
  if (!game.enabled) throw new AppError(403, 'GAME_DISABLED', 'This game is currently closed.')
  const cost = checkStakes({ bet, side }, rules)
  const user = await activeUser(userId)
  if (await BlackjackRound.exists({ user: userId, status: 'active' })) throw conflict('ROUND_IN_PROGRESS', 'Finish the hand on the table first.')
  if (user.balance < cost) throw insufficient()

  const state = newRound({ bet, side: { pairs: side?.pairs || 0, threes: side?.threes || 0 } }, rules, secureRandomInt)
  const settled = state.phase === 'settled'

  const out = await withOptionalTransaction(async (session) => {
    let balance = await debit(userId, cost, session)
    if (balance === null) throw insufficient()
    let doc
    try {
      ;[doc] = await BlackjackRound.create(
        [{ user: userId, gameId: game.gameId, requestId, configVersion: game.version, rules, status: settled ? 'settled' : 'active', state }],
        { session },
      )
    } catch (err) {
      if (!session) await credit(userId, cost, undefined) // no transaction: put the coins back by hand
      if (err?.code === 11000) throw conflict('ROUND_IN_PROGRESS', 'Finish the hand on the table first.')
      throw err
    }
    await Transaction.create([{ user: userId, type: 'bet', amount: -cost, balanceAfter: balance, gameId: game.gameId }], { session })
    if (settled) balance = await settleRound(doc, user, state, session)
    return view(doc.toObject(), balance)
  })
  afterMoney(userId, user, out.balance, state, game.name)
  return out
}

/** Applies one player action to the round on the table. */
export async function actBlackjack(userId, { roundId, action, seq, requestId }) {
  const doc = await BlackjackRound.findOne({ _id: roundId, user: userId }).lean()
  if (!doc) throw notFound('This hand is no longer on the table.')
  const balanceNow = async () => (await User.findById(userId, { balance: 1 }).lean()).balance
  if (doc.lastRequestId === requestId) return view(doc, await balanceNow(), true)
  if (doc.status !== 'active') throw conflict('ROUND_OVER', 'This hand is already finished.')
  if (doc.seq !== seq) throw Object.assign(conflict('STALE_ROUND', 'The table moved on. Refreshing…'), { details: view(doc, await balanceNow()) })

  const user = await activeUser(userId)
  const cost = actionCost(doc.state, action)
  if (cost > user.balance) throw insufficient()
  let state
  try {
    state = applyAction(doc.state, action, doc.rules)
  } catch (err) {
    if (err.code === 'ILLEGAL_ACTION') throw badRequest('ILLEGAL_ACTION', err.message)
    throw err
  }
  const settled = state.phase === 'settled'

  const out = await withOptionalTransaction(async (session) => {
    let balance = user.balance
    if (cost) {
      balance = await debit(userId, cost, session)
      if (balance === null) throw insufficient()
    }
    const updated = await BlackjackRound.findOneAndUpdate(
      { _id: doc._id, status: 'active', seq },
      {
        $set: { state, status: settled ? 'settled' : 'active', lastRequestId: requestId },
        $inc: { seq: 1 },
        $push: { actions: { action, at: new Date() } },
      },
      { new: true, session },
    ).lean()
    if (!updated) {
      if (cost && !session) await credit(userId, cost, undefined)
      throw conflict('STALE_ROUND', 'The table moved on. Refreshing…')
    }
    if (cost) await Transaction.create([{ user: userId, type: 'bet', amount: -cost, balanceAfter: balance, gameId: doc.gameId }], { session })
    if (settled) balance = await settleRound(updated, user, state, session)
    return view(updated, balance)
  })
  afterMoney(userId, user, out.balance, state, 'Twenty-One Noir')
  return out
}

/** Balance, the unfinished round (if any) and recent results. */
export async function getBlackjackState(userId, gameId = 'blackjack') {
  const [user, active, rounds] = await Promise.all([
    User.findById(userId).select('balance').lean(),
    BlackjackRound.findOne({ user: userId, gameId, status: 'active' }).lean(),
    GameRound.find({ user: userId, gameId }, { outcome: 1, stake: 1, cost: 1, win: 1, createdAt: 1 }).sort({ createdAt: -1, _id: -1 }).limit(RECENT_HANDS).lean(),
  ])
  return {
    balance: user?.balance ?? 0,
    round: active ? view(active, user.balance).round : null,
    recent: rounds.map((r) => ({ id: r._id.toString(), result: r.outcome.result, net: r.outcome.net, wagered: r.cost, dealerTotal: r.outcome.dealerTotal, totals: r.outcome.hands.map((h) => h.total), at: r.createdAt })),
  }
}
