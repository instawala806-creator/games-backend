import mongoose from 'mongoose'
import { User } from '../models/User.js'
import { GameRound } from '../models/GameRound.js'
import { Transaction } from '../models/Transaction.js'
import { AuditLog } from '../models/AuditLog.js'
import { GameConfig } from '../models/GameConfig.js'
import { invalidateGameCache, validateSettings } from './gameConfig.service.js'
import { withOptionalTransaction } from '../config/db.js'
import { emitBalance } from '../realtime/index.js'
import { AppError, notFound } from '../utils/AppError.js'

// Everything the admin panel reads and writes.
//
// Two rules hold throughout. Nothing here trusts a number the browser sent:
// amounts, limits and roles are all checked again on this side. And nothing
// here edits a player's balance quietly — every coin an operator moves gets
// a ledger row of its own, with the reason they typed, so the balance can
// still be reconciled from the ledger afterwards.

const since = (ms) => new Date(Date.now() - ms)
const DAY = 86_400_000

/** Stakes, payouts and the house's margin over a window. */
async function wagering(from) {
  const [row] = await GameRound.aggregate([
    ...(from ? [{ $match: { createdAt: { $gte: from } } }] : []),
    {
      $group: {
        _id: null,
        rounds: { $sum: 1 },
        staked: { $sum: '$cost' },
        paid: { $sum: '$win' },
        players: { $addToSet: '$user' },
      },
    },
    { $project: { _id: 0, rounds: 1, staked: 1, paid: 1, players: { $size: '$players' } } },
  ])
  const r = row ?? { rounds: 0, staked: 0, paid: 0, players: 0 }
  return { ...r, margin: r.staked - r.paid }
}

/** The numbers an operator looks at first thing in the morning. */
export async function overview() {
  const [players, active, suspended, newToday, newWeek, coins, today, week, allTime, byGame] = await Promise.all([
    User.countDocuments({}),
    User.countDocuments({ status: 'active' }),
    User.countDocuments({ status: 'suspended' }),
    User.countDocuments({ createdAt: { $gte: since(DAY) } }),
    User.countDocuments({ createdAt: { $gte: since(7 * DAY) } }),
    User.aggregate([{ $group: { _id: null, total: { $sum: '$balance' } } }]),
    wagering(since(DAY)),
    wagering(since(7 * DAY)),
    wagering(null),
    GameRound.aggregate([
      { $match: { createdAt: { $gte: since(7 * DAY) } } },
      {
        $group: {
          _id: '$gameId',
          rounds: { $sum: 1 },
          staked: { $sum: '$cost' },
          paid: { $sum: '$win' },
          players: { $addToSet: '$user' },
        },
      },
      { $project: { _id: 0, gameId: '$_id', rounds: 1, staked: 1, paid: 1, players: { $size: '$players' } } },
      { $sort: { staked: -1 } },
    ]),
  ])

  return {
    players: { total: players, active, suspended, newToday, newWeek },
    coinsInPlay: coins[0]?.total ?? 0,
    windows: { today, week, allTime },
    byGame: byGame.map((g) => ({
      ...g,
      margin: g.staked - g.paid,
      // Return to player over the window. On a small sample this swings
      // widely; it is the long run that should sit near the configured RTP.
      rtp: g.staked > 0 ? g.paid / g.staked : null,
    })),
  }
}

const USER_FIELDS = { username: 1, email: 1, role: 1, status: 1, balance: 1, createdAt: 1, lastLoginAt: 1 }

/** One page of players, newest first, optionally filtered. */
export async function listUsers({ query, status, role, page = 1, limit = 20 }) {
  const where = {}
  if (status) where.status = status
  if (role) where.role = role
  if (query) {
    // Escaped: a player's search text is data, never part of the pattern.
    const safe = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const rx = new RegExp(safe, 'i')
    where.$or = [{ username: rx }, { email: rx }]
  }
  const [rows, total] = await Promise.all([
    User.find(where, USER_FIELDS).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    User.countDocuments(where),
  ])
  return { users: rows.map(shapeUser), total, page, limit }
}

const shapeUser = (u) => ({
  id: String(u._id),
  username: u.username,
  email: u.email,
  role: u.role,
  status: u.status,
  balance: u.balance,
  createdAt: u.createdAt,
  lastLoginAt: u.lastLoginAt ?? null,
})

/** One player in full: who they are, what they have played, what they hold. */
export async function userDetail(id) {
  if (!mongoose.isValidObjectId(id)) throw notFound('No such player.')
  const user = await User.findById(id, USER_FIELDS).lean()
  if (!user) throw notFound('No such player.')

  const [play, rounds, transactions] = await Promise.all([
    GameRound.aggregate([
      { $match: { user: new mongoose.Types.ObjectId(String(id)) } },
      { $group: { _id: '$gameId', rounds: { $sum: 1 }, staked: { $sum: '$cost' }, paid: { $sum: '$win' } } },
      { $project: { _id: 0, gameId: '$_id', rounds: 1, staked: 1, paid: 1 } },
      { $sort: { staked: -1 } },
    ]),
    GameRound.find({ user: id }, { gameId: 1, stake: 1, cost: 1, win: 1, createdAt: 1, balanceAfter: 1 })
      .sort({ createdAt: -1 })
      .limit(25)
      .lean(),
    Transaction.find({ user: id }, { type: 1, amount: 1, balanceAfter: 1, gameId: 1, note: 1, createdAt: 1 })
      .sort({ createdAt: -1 })
      .limit(25)
      .lean(),
  ])

  const lifetime = play.reduce(
    (t, g) => ({ rounds: t.rounds + g.rounds, staked: t.staked + g.staked, paid: t.paid + g.paid }),
    { rounds: 0, staked: 0, paid: 0 },
  )

  return {
    user: shapeUser(user),
    lifetime: { ...lifetime, net: lifetime.paid - lifetime.staked },
    byGame: play,
    rounds: rounds.map((r) => ({
      id: String(r._id),
      gameId: r.gameId,
      stake: r.stake,
      cost: r.cost,
      win: r.win,
      balanceAfter: r.balanceAfter,
      at: r.createdAt,
    })),
    transactions: transactions.map((t) => ({
      id: String(t._id),
      type: t.type,
      amount: t.amount,
      balanceAfter: t.balanceAfter,
      gameId: t.gameId ?? null,
      note: t.note ?? null,
      at: t.createdAt,
    })),
  }
}

/**
 * Credits or debits a player's coins by hand.
 *
 * The write is conditional, so a debit can never take an account below zero
 * even if two operators press the button at the same moment, and the ledger
 * row carries the reason the operator gave.
 */
export async function adjustBalance({ userId, amount, note }) {
  if (!mongoose.isValidObjectId(userId)) throw notFound('No such player.')
  if (!Number.isInteger(amount) || amount === 0) throw new AppError(400, 'BAD_AMOUNT', 'Enter a whole number of coins.')

  const result = await withOptionalTransaction(async (session) => {
    const where = { _id: userId }
    if (amount < 0) where.balance = { $gte: -amount }
    const user = await User.findOneAndUpdate(
      where,
      { $inc: { balance: amount } },
      { returnDocument: 'after', projection: { balance: 1, username: 1 }, session },
    ).lean()
    if (!user) return null
    await Transaction.create([{ user: userId, type: 'admin_adjust', amount, balanceAfter: user.balance, note }], { session })
    return user
  })

  if (!result) {
    const exists = await User.exists({ _id: userId })
    if (!exists) throw notFound('No such player.')
    throw new AppError(409, 'INSUFFICIENT_FUNDS', 'That would take the balance below zero.')
  }
  emitBalance(String(userId), result.balance)
  return { balance: result.balance, username: result.username }
}

/** Suspends, restores, or changes what a player is allowed to do. */
export async function setUserFlags(userId, { status, role }) {
  if (!mongoose.isValidObjectId(userId)) throw notFound('No such player.')
  const set = {}
  if (status) set.status = status
  if (role) set.role = role
  if (!Object.keys(set).length) throw new AppError(400, 'NOTHING_TO_DO', 'Nothing was changed.')

  // Suspending or demoting somebody must end the sessions they already have,
  // or the change would not take effect until their cookie expired.
  const update = { $set: set }
  if (status === 'suspended' || role) update.$inc = { tokenVersion: 1 }

  const user = await User.findByIdAndUpdate(userId, update, { returnDocument: 'after', projection: USER_FIELDS }).lean()
  if (!user) throw notFound('No such player.')
  return shapeUser(user)
}

// ------------------------------------------------------------------- games

export async function listGameConfigs() {
  const games = await GameConfig.find({}).sort({ createdAt: 1 }).lean()
  return games.map((g) => ({
    gameId: g.gameId,
    name: g.name,
    type: g.type,
    enabled: g.enabled,
    status: g.status,
    version: g.version,
    settings: g.settings,
    updatedAt: g.updatedAt,
  }))
}

/**
 * Changes a game's rules.
 *
 * Settings go through the same schema the game itself validates with, so a
 * figure that would stop the game from starting is refused here instead of
 * at the next boot. Any accepted change bumps the version, which is stamped
 * on every round played afterwards — the record stays readable.
 */
export async function updateGame(gameId, { enabled, status, settings }) {
  const game = await GameConfig.findOne({ gameId })
  if (!game) throw notFound('No such game.')

  const set = {}
  if (enabled !== undefined) set.enabled = enabled
  if (status !== undefined) set.status = status

  let rulesChanged = false
  if (settings !== undefined) {
    const merged = { ...game.settings, ...settings }
    const checked = validateSettings(game.type, merged)
    rulesChanged = JSON.stringify(checked) !== JSON.stringify(game.settings)
    set.settings = checked
  }
  if (!Object.keys(set).length) throw new AppError(400, 'NOTHING_TO_DO', 'Nothing was changed.')

  const update = { $set: set }
  if (rulesChanged) update.$inc = { version: 1 }
  const saved = await GameConfig.findOneAndUpdate({ gameId }, update, { returnDocument: 'after' }).lean()
  invalidateGameCache(gameId)
  return { gameId: saved.gameId, enabled: saved.enabled, status: saved.status, version: saved.version, settings: saved.settings }
}

// ------------------------------------------------------- rounds and history

/** Recent rounds across the floor, newest first. */
export async function listRounds({ gameId, userId, page = 1, limit = 25 }) {
  const where = {}
  if (gameId) where.gameId = gameId
  if (userId && mongoose.isValidObjectId(userId)) where.user = userId
  const [rows, total] = await Promise.all([
    GameRound.find(where, { user: 1, gameId: 1, stake: 1, cost: 1, win: 1, createdAt: 1, configVersion: 1 })
      .populate('user', 'username')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    GameRound.countDocuments(where),
  ])
  return {
    rounds: rows.map((r) => ({
      id: String(r._id),
      user: r.user ? { id: String(r.user._id), username: r.user.username } : null,
      gameId: r.gameId,
      stake: r.stake,
      cost: r.cost,
      win: r.win,
      configVersion: r.configVersion,
      at: r.createdAt,
    })),
    total,
    page,
    limit,
  }
}

/** The trail of what operators and the auth system have done. */
export async function listActivity({ action, page = 1, limit = 30 }) {
  const where = action ? { action } : {}
  const [rows, total] = await Promise.all([
    AuditLog.find(where).populate('actor', 'username').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    AuditLog.countDocuments(where),
  ])
  return {
    events: rows.map((e) => ({
      id: String(e._id),
      actor: e.actor ? { id: String(e.actor._id), username: e.actor.username } : null,
      action: e.action,
      target: e.target ?? null,
      meta: e.meta ?? null,
      ip: e.ip ?? null,
      at: e.createdAt,
    })),
    total,
    page,
    limit,
  }
}

/**
 * Gives the accounts named in ADMIN_EMAILS the admin role at boot.
 *
 * This names who may reach the panel; it never creates an account or sets a
 * password, so there is no default admin login to find. An address that has
 * not registered yet is simply skipped, and picked up on a later boot.
 */
export async function syncAdminsFromEnv(emails) {
  if (!emails?.length) return []
  const res = await User.updateMany({ email: { $in: emails }, role: { $ne: 'admin' } }, { $set: { role: 'admin' }, $inc: { tokenVersion: 1 } })
  if (!res.modifiedCount) return []
  const promoted = await User.find({ email: { $in: emails }, role: 'admin' }, { email: 1 }).lean()
  return promoted.map((u) => u.email)
}
