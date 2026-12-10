import { randomUUID } from 'node:crypto'
import { User } from '../models/User.js'
import { GameRound } from '../models/GameRound.js'
import { Transaction } from '../models/Transaction.js'
import { BlackjackTableRound } from '../models/BlackjackTableRound.js'
import { LiveTable, TableError } from '../games/blackjack/LiveTable.js'
import { secureRandomInt } from './rng.service.js'
import { getPlayableGame } from './gameConfig.service.js'
import { withOptionalTransaction } from '../config/db.js'
import { emitBalance, publishWin } from '../realtime/index.js'
import { LIVE_FEED_MIN_MULTIPLIER } from './slot.service.js'
import { logger } from '../utils/logger.js'

const GAME_ID = 'blackjack'
const room = (tableId) => `bj:${tableId}`

// ---------------------------------------------------------------- the bank
// Every coin a live table moves goes through here: atomic, never below zero,
// written to the ledger and to the round document (for crash refunds).

export const bank = {
  async balance(userId) {
    return (await User.findById(userId, { balance: 1 }).lean())?.balance ?? 0
  },

  async openRound(tableId, version) {
    const doc = await BlackjackTableRound.create({ gameId: GAME_ID, tableId, configVersion: version, status: 'active', players: [] })
    return doc._id
  },

  /** Takes coins if the balance covers them. Returns false otherwise. */
  async debit(userId, amount, { roundId, seat }) {
    if (amount <= 0) return true
    const ok = await withOptionalTransaction(async (session) => {
      const user = await User.findOneAndUpdate(
        { _id: userId, status: 'active', balance: { $gte: amount } },
        { $inc: { balance: -amount } },
        { returnDocument: 'after', projection: { balance: 1 }, session },
      ).lean()
      if (!user) return null
      await Transaction.create([{ user: userId, type: 'bet', amount: -amount, balanceAfter: user.balance, gameId: GAME_ID }], { session })
      const bumped = await BlackjackTableRound.updateOne({ _id: roundId, 'players.user': userId }, { $inc: { 'players.$.debited': amount } }, { session })
      if (!bumped.matchedCount) {
        await BlackjackTableRound.updateOne({ _id: roundId }, { $push: { players: { user: userId, seat, debited: amount } } }, { session })
      }
      return user.balance
    })
    if (ok === null) return false
    emitBalance(String(userId), ok)
    return true
  },

  /** Pays a player's winnings and files the round in their history. */
  async settle(userId, { roundId, tableId, seat, username, version, wagered, returned, summary }) {
    const balance = await withOptionalTransaction(async (session) => {
      let bal = (await User.findById(userId, { balance: 1 }, { session }).lean()).balance
      const [round] = await GameRound.create(
        [
          {
            user: userId,
            gameId: GAME_ID,
            requestId: `live:${roundId}:${seat}`,
            configVersion: version,
            stake: summary.hands.reduce((t, h) => t + h.bet, 0),
            cost: wagered,
            win: returned,
            outcome: { ...summary, live: { table: tableId, seat } },
            balanceBefore: bal + wagered,
            balanceAfter: bal + returned,
          },
        ],
        { session },
      )
      if (returned > 0) {
        const user = await User.findOneAndUpdate({ _id: userId }, { $inc: { balance: returned } }, { returnDocument: 'after', projection: { balance: 1 }, session }).lean()
        bal = user.balance
        await Transaction.create([{ user: userId, type: 'win', amount: returned, balanceAfter: bal, gameId: GAME_ID, round: round._id }], { session })
      }
      await BlackjackTableRound.updateOne(
        { _id: roundId, 'players.user': userId },
        { $set: { 'players.$.credited': returned, 'players.$.settled': true } },
        { session },
      )
      return bal
    })
    emitBalance(String(userId), balance)
    if (returned > 0 && returned >= wagered * LIVE_FEED_MIN_MULTIPLIER) {
      publishWin({ username, gameId: GAME_ID, gameName: 'Twenty-One Noir', win: returned, stake: wagered })
    }
  },

  async closeRound(roundId, dealer, status) {
    await BlackjackTableRound.updateOne({ _id: roundId }, { $set: { status, dealer, settledAt: new Date() } })
  },

  /** Cancels a round: players not yet paid get back everything they staked in it. */
  async refundRound(roundId, note = 'Live table round cancelled') {
    const round = await BlackjackTableRound.findOne({ _id: roundId, status: 'active' }).lean()
    if (!round) return 0
    for (const p of round.players) {
      if (p.settled || p.debited <= 0) continue
      const balance = await withOptionalTransaction(async (session) => {
        const user = await User.findOneAndUpdate({ _id: p.user }, { $inc: { balance: p.debited } }, { returnDocument: 'after', projection: { balance: 1 }, session }).lean()
        if (!user) return null
        await Transaction.create([{ user: p.user, type: 'refund', amount: p.debited, balanceAfter: user.balance, gameId: GAME_ID, note }], { session })
        await BlackjackTableRound.updateOne({ _id: roundId, 'players.user': p.user }, { $set: { 'players.$.settled': true } }, { session })
        return user.balance
      })
      if (balance !== null) emitBalance(String(p.user), balance)
    }
    await BlackjackTableRound.updateOne({ _id: roundId }, { $set: { status: 'void', settledAt: new Date() } })
    logger.info('blackjack.round_refunded', { roundId: String(roundId), players: round.players.length })
    return round.players.length
  },
}

/**
 * Rounds still "active" at start-up were cut short (restart or crash): give
 * every player back what they staked and haven't been paid for.
 */
export async function refundInterruptedRounds() {
  const open = await BlackjackTableRound.find({ status: 'active' }, { _id: 1 }).lean()
  for (const r of open) await bank.refundRound(r._id, 'Live table round interrupted')
  return open.length
}

// ------------------------------------------------------------- the tables

const tables = new Map()
const seatedAt = new Map() // userId -> tableId (one seat per player across all tables)
const presence = new Map() // userId -> Set of socket ids watching their table

async function loadRules() {
  const { game, settings } = await getPlayableGame(GAME_ID, 'blackjack')
  return { rules: settings, version: game.version, enabled: game.enabled }
}

export function listLiveTables() {
  return [...tables.values()].map((t) => ({
    id: t.id,
    name: t.name,
    seats: t.seats.length,
    taken: t.seats.filter(Boolean).length,
    phase: t.phase,
  }))
}

export function getLiveTable(id) {
  return tables.get(id)
}

/**
 * Creates the tables and wires them to Socket.io. `timing` can be shortened
 * for tests. Returns a stop() function.
 */
export async function startLiveTables(io, { timing } = {}) {
  await refundInterruptedRounds()
  const { rules } = await loadRules()
  const t = { second: 1000, deal: 380, dealer: 650, reveal: 700, ...timing }
  for (let n = 1; n <= rules.live.tables; n++) {
    const id = `t${n}`
    const table = new LiveTable({
      id,
      name: `Table ${n}`,
      seats: rules.live.seats,
      rules,
      deps: {
        bank,
        loadRules,
        rng: secureRandomInt,
        timing: t,
        emit: (view) => io?.to(room(id)).emit('bj:state', view),
        notify: (userId, text) => io?.to(`user:${userId}`).emit('bj:notice', { tableId: id, text }),
        notifyAll: (tbl, text) => io?.to(room(tbl.id)).emit('bj:notice', { tableId: tbl.id, text }),
        onError: (err) => logger.error('blackjack.table_error', { table: id, message: err.message, stack: err.stack }),
      },
    })
    tables.set(id, table)
  }
  if (io) io.on('connection', (socket) => attachSocket(socket))
  logger.info('blackjack.live_ready', { tables: tables.size })
  return () => {
    for (const tbl of tables.values()) tbl.stop()
    tables.clear()
    seatedAt.clear()
    presence.clear()
  }
}

// --------------------------------------------------------------- sockets

const reply = (ack, data) => typeof ack === 'function' && ack(data)
const fail = (ack, err) => {
  if (!(err instanceof TableError)) logger.error('blackjack.socket_error', { message: err.message, stack: err.stack })
  reply(ack, { ok: false, error: { code: err.code ?? 'INTERNAL', message: err instanceof TableError ? err.message : 'Something went wrong. Please try again.' } })
}

function attachSocket(socket) {
  const userId = socket.data.userId ?? null
  let watching = null
  let budget = 30 // simple flood guard: 30 events, refilled every 5 s
  const refill = setInterval(() => (budget = 30), 5000)
  refill.unref?.()

  const guard = (handler, needsUser = true) => async (payload = {}, ack) => {
    if (typeof payload === 'function') [payload, ack] = [{}, payload]
    if (budget-- <= 0) return fail(ack, new TableError('RATE_LIMITED', 'Slow down a little.'))
    if (needsUser && !userId) return fail(ack, new TableError('UNAUTHORIZED', 'Sign in to play.'))
    try {
      reply(ack, { ok: true, ...(await handler(payload ?? {})) })
    } catch (err) {
      fail(ack, err)
    }
  }

  const tableOrThrow = (id) => {
    const t = tables.get(id)
    if (!t) throw new TableError('NO_TABLE', 'That table does not exist.')
    return t
  }

  const markPresent = (on) => {
    if (!userId) return
    const set = presence.get(userId) ?? new Set()
    if (on) set.add(socket.id)
    else set.delete(socket.id)
    if (set.size) presence.set(userId, set)
    else presence.delete(userId)
  }

  socket.on(
    'bj:watch',
    guard(async ({ tableId }) => {
      const table = tableOrThrow(tableId)
      if (watching && watching !== tableId) {
        socket.leave(room(watching))
        markPresent(false)
      }
      watching = tableId
      socket.join(room(tableId))
      if (userId && seatedAt.get(userId) === tableId) {
        markPresent(true)
        // Don't make the page wait for the table's queue (a slow round in progress).
        table.setAway(userId, false).catch(() => {})
      }
      return { state: table.view(), tables: listLiveTables() }
    }, false),
  )

  socket.on(
    'bj:sit',
    guard(async ({ tableId, seat }) => {
      const table = tableOrThrow(tableId)
      const elsewhere = seatedAt.get(userId)
      if (elsewhere && elsewhere !== tableId && tables.get(elsewhere)?.seatOf(userId) >= 0) {
        throw new TableError('SEATED_ELSEWHERE', `You already have a seat at ${tables.get(elsewhere).name}.`)
      }
      const user = await User.findById(userId, { username: 1, status: 1 }).lean()
      if (!user || user.status !== 'active') throw new TableError('FORBIDDEN', 'This account cannot play right now.')
      const index = await table.sit({ id: userId, name: user.username }, seat)
      seatedAt.set(userId, tableId)
      if (watching === tableId) markPresent(true)
      return { seat: index }
    }),
  )

  socket.on(
    'bj:leave',
    guard(async () => {
      const tableId = seatedAt.get(userId)
      if (!tableId) return {}
      await tables.get(tableId)?.leave(userId)
      seatedAt.delete(userId)
      presence.delete(userId)
      return {}
    }),
  )

  const seatedTable = () => {
    const tableId = seatedAt.get(userId)
    const table = tableId && tables.get(tableId)
    if (!table || table.seatOf(userId) < 0) throw new TableError('NOT_SEATED', 'Take a seat first.')
    return table
  }

  socket.on(
    'bj:bet',
    guard(async ({ main, pairs, threes }) => ({ stake: await seatedTable().bet(userId, { main, pairs, threes }) })),
  )
  socket.on(
    'bj:clear',
    guard(async () => {
      await seatedTable().clearBet(userId)
      return {}
    }),
  )
  socket.on(
    'bj:act',
    guard(async ({ action }) => {
      const table = seatedTable()
      if (action === 'insurance' || action === 'no-insurance') await table.insurance(userId, action === 'insurance')
      else if (['hit', 'stand', 'double', 'split'].includes(action)) await table.act(userId, action)
      else throw new TableError('ILLEGAL_ACTION', 'Unknown move.')
      return {}
    }),
  )

  socket.on('disconnect', () => {
    clearInterval(refill)
    if (!userId) return
    const set = presence.get(userId)
    if (!set?.delete(socket.id) || set.size) return
    presence.delete(userId)
    const tableId = seatedAt.get(userId)
    const table = tableId && tables.get(tableId)
    if (!table) return
    table
      .setAway(userId, true)
      .then(() => {
        if (table.seatOf(userId) < 0) seatedAt.delete(userId)
      })
      .catch(() => {})
  })
}

// Exported for tests.
export const __test = { tables, seatedAt, presence, newId: randomUUID }
