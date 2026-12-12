import { User } from '../models/User.js'
import { GameRound } from '../models/GameRound.js'
import { Transaction } from '../models/Transaction.js'
import { CrashRound } from '../models/CrashRound.js'
import { CrashChain } from '../models/CrashChain.js'
import { CrashError, CrashGame } from '../games/crash/CrashGame.js'
import { buildSeedChain, sha256 } from '../games/crash/engine.js'
import { getPlayableGame } from './gameConfig.service.js'
import { withOptionalTransaction } from '../config/db.js'
import { emitBalance, maskName, publishWin } from '../realtime/index.js'
import { LIVE_FEED_MIN_MULTIPLIER } from './slot.service.js'
import { logger } from '../utils/logger.js'

const GAME_ID = 'crash'
const GAME_NAME = 'Brass Ascent'
const ROOM = 'crash'

// --------------------------------------------------------------- the chain

const readChain = () => CrashChain.findOne({ gameId: GAME_ID }).select('+terminalSeed +retired').lean()

/** Rebuilds a chain in memory from its one stored secret and checks it. */
function materialise(doc) {
  const { chain } = buildSeedChain(doc.length, doc.terminalSeed)
  if (sha256(chain[0]) !== doc.commitment) throw new Error('Crash seed chain does not match its published commitment.')
  return {
    chain,
    commitment: doc.commitment,
    salt: doc.salt,
    houseEdge: doc.houseEdge,
    length: doc.length,
    generation: doc.generation ?? 1,
    startRoundNo: doc.startRoundNo ?? 0,
  }
}

/**
 * Loads the committed seed chain, or commits to a new one the first time the
 * game runs. The chain is rebuilt in memory from the single stored secret;
 * `cursor` is advanced in the database before a seed is used, so a restart
 * can never replay a round players have already seen.
 *
 * A chain is finite — twenty thousand rounds is a few days of play — so when
 * the last seed is spent the table commits to the next one and carries on.
 * The chain it leaves behind is kept whole, secret included, so the rounds it
 * produced can still be checked; round numbers keep counting forward.
 */
export async function loadChain({ salt, houseEdge, chainLength }) {
  let doc = await readChain()
  if (!doc) {
    const { chain, commitment } = buildSeedChain(chainLength)
    await CrashChain.create({
      gameId: GAME_ID,
      terminalSeed: chain[chain.length - 1],
      length: chainLength,
      commitment,
      salt,
      houseEdge,
      generation: 1,
      startRoundNo: 0,
    })
    doc = await readChain()
    logger.info('crash.chain_committed', { commitment, length: chainLength, generation: 1 })
  }
  // A chain committed before the table could roll over has neither field.
  // Write them once, so the claim below matches the document it is for.
  if (doc.generation == null || doc.startRoundNo == null) {
    await CrashChain.updateOne(
      { gameId: GAME_ID },
      { $set: { generation: doc.generation ?? 1, startRoundNo: doc.startRoundNo ?? 0 } },
    )
    doc = await readChain()
    logger.info('crash.chain_numbered', { generation: doc.generation, startRoundNo: doc.startRoundNo })
  }
  let active = materialise(doc)

  /**
   * The current chain is spent: commit to the next one. The old chain moves
   * into `retired` in the same write that publishes the new commitment, so
   * there is never a moment where one of them is missing.
   */
  async function rollOver() {
    const current = await readChain()
    // Another boot of the server may have done this already.
    if ((current.generation ?? 1) !== active.generation) return materialise(current)

    const { chain, commitment } = buildSeedChain(current.length)
    const generation = (current.generation ?? 1) + 1
    const startRoundNo = (current.startRoundNo ?? 0) + current.length
    await CrashChain.updateOne(
      { gameId: GAME_ID, generation: current.generation ?? 1 },
      {
        $set: {
          terminalSeed: chain[chain.length - 1],
          commitment,
          cursor: 0,
          generation,
          startRoundNo,
          exhaustedAt: null,
        },
        $push: {
          retired: {
            generation: current.generation ?? 1,
            commitment: current.commitment,
            terminalSeed: current.terminalSeed,
            length: current.length,
            salt: current.salt,
            houseEdge: current.houseEdge,
            startRoundNo: current.startRoundNo ?? 0,
            retiredAt: new Date(),
          },
        },
      },
    )
    logger.info('crash.chain_rolled_over', { generation, commitment, startRoundNo })
    return materialise(await readChain())
  }

  return {
    get commitment() {
      return active.commitment
    },
    get salt() {
      return active.salt
    },
    get houseEdge() {
      return active.houseEdge
    },
    get length() {
      return active.length
    },
    get generation() {
      return active.generation
    },
    /** Claims the next seed, moving on to a fresh chain when this one ends. */
    async next() {
      for (let attempt = 0; attempt < 2; attempt++) {
        const moved = await CrashChain.findOneAndUpdate(
          { gameId: GAME_ID, generation: active.generation, cursor: { $lt: active.length } },
          { $inc: { cursor: 1 } },
          { returnDocument: 'before', projection: { cursor: 1 } },
        ).lean()
        if (moved) {
          const index = moved.cursor
          const seed = active.chain[index]
          return { roundNo: active.startRoundNo + index, seed, hash: sha256(seed), commitment: active.commitment }
        }
        active = await rollOver()
      }
      throw new Error('Crash seed chain could not be rolled over.')
    },
  }
}

// ----------------------------------------------------------------- the bank
// Every coin the game moves goes through here: atomic, never below zero,
// written to the ledger and to the round document so nothing can be lost.

export const bank = {
  async openRound({ roundNo, seed, hash, crashPoint, version, commitment = null }) {
    const doc = await CrashRound.create({ gameId: GAME_ID, roundNo, configVersion: version, seed, hash, commitment, crashPoint, status: 'betting', bets: [] })
    return doc._id
  },

  async startRound(roundId, startedAt) {
    await CrashRound.updateOne({ _id: roundId }, { $set: { status: 'running', startedAt } })
  },

  async closeRound(roundId, crashedAt) {
    await CrashRound.updateOne({ _id: roundId }, { $set: { status: 'settled', crashedAt } })
  },

  /** Takes the stake if the balance covers it, and records the bet on the round. */
  async debit(userId, amount, { roundId, slot, username, autoCashOut }) {
    const balance = await withOptionalTransaction(async (session) => {
      const user = await User.findOneAndUpdate(
        { _id: userId, status: 'active', balance: { $gte: amount } },
        { $inc: { balance: -amount } },
        { returnDocument: 'after', projection: { balance: 1 }, session },
      ).lean()
      if (!user) return null
      await Transaction.create([{ user: userId, type: 'bet', amount: -amount, balanceAfter: user.balance, gameId: GAME_ID }], { session })
      await CrashRound.updateOne(
        { _id: roundId },
        { $push: { bets: { user: userId, username, slot, stake: amount, debited: amount, autoCashOut } } },
        { session },
      )
      return user.balance
    })
    if (balance === null) return false
    emitBalance(String(userId), balance)
    return true
  },

  /** Hands one stake back before the climb starts. */
  async refundBet(roundId, bet, note) {
    const balance = await withOptionalTransaction(async (session) => {
      const user = await User.findOneAndUpdate({ _id: bet.user }, { $inc: { balance: bet.stake } }, { returnDocument: 'after', projection: { balance: 1 }, session }).lean()
      if (!user) return null
      await Transaction.create([{ user: bet.user, type: 'refund', amount: bet.stake, balanceAfter: user.balance, gameId: GAME_ID, note }], { session })
      await CrashRound.updateOne({ _id: roundId }, { $pull: { bets: { user: bet.user, slot: bet.slot } } }, { session })
      return user.balance
    })
    if (balance !== null) emitBalance(String(bet.user), balance)
  },

  /** Closes one bet: files it in the player's history and pays anything won. */
  async settle(bet, { round, version, payout, multiplier }) {
    const balance = await withOptionalTransaction(async (session) => {
      let bal = (await User.findById(bet.user, { balance: 1 }, { session }).lean())?.balance ?? 0
      const [history] = await GameRound.create(
        [
          {
            user: bet.user,
            gameId: GAME_ID,
            requestId: `crash:${round.roundNo}:${bet.slot}`,
            configVersion: version,
            stake: bet.stake,
            cost: bet.stake,
            win: payout,
            outcome: {
              roundNo: round.roundNo,
              crashPoint: round.crashPoint,
              cashedAt: multiplier,
              auto: bet.auto,
              autoCashOut: bet.autoCashOut,
              slot: bet.slot,
              hash: round.hash,
            },
            balanceBefore: bal + bet.stake,
            balanceAfter: bal + payout,
          },
        ],
        { session },
      )
      if (payout > 0) {
        const user = await User.findOneAndUpdate({ _id: bet.user }, { $inc: { balance: payout } }, { returnDocument: 'after', projection: { balance: 1 }, session }).lean()
        bal = user.balance
        await Transaction.create([{ user: bet.user, type: 'win', amount: payout, balanceAfter: bal, gameId: GAME_ID, round: history._id }], { session })
      }
      await CrashRound.updateOne(
        { _id: round.id, 'bets.user': bet.user, 'bets.slot': bet.slot },
        { $set: { 'bets.$.cashedAt': multiplier, 'bets.$.auto': bet.auto, 'bets.$.payout': payout, 'bets.$.settled': true } },
        { session },
      )
      return bal
    })
    emitBalance(String(bet.user), balance)
    if (payout >= bet.stake * LIVE_FEED_MIN_MULTIPLIER) {
      publishWin({ username: bet.username, gameId: GAME_ID, gameName: GAME_NAME, win: payout, stake: bet.stake })
    }
  },

  /** Cancels a round: anybody not already paid gets their stake back. */
  async refundRound(roundId, note = 'Round cancelled') {
    const round = await CrashRound.findOne({ _id: roundId, status: { $in: ['betting', 'running'] } }).lean()
    if (!round) return 0
    for (const bet of round.bets) {
      if (bet.settled || bet.debited <= 0) continue
      const balance = await withOptionalTransaction(async (session) => {
        const user = await User.findOneAndUpdate({ _id: bet.user }, { $inc: { balance: bet.debited } }, { returnDocument: 'after', projection: { balance: 1 }, session }).lean()
        if (!user) return null
        await Transaction.create([{ user: bet.user, type: 'refund', amount: bet.debited, balanceAfter: user.balance, gameId: GAME_ID, note }], { session })
        await CrashRound.updateOne(
          { _id: roundId, 'bets.user': bet.user, 'bets.slot': bet.slot },
          { $set: { 'bets.$.settled': true } },
          { session },
        )
        return user.balance
      })
      if (balance !== null) emitBalance(String(bet.user), balance)
    }
    await CrashRound.updateOne({ _id: roundId }, { $set: { status: 'void', crashedAt: new Date() } })
    logger.info('crash.round_refunded', { roundId: String(roundId), bets: round.bets.length })
    return round.bets.length
  },
}

/** Rounds left open by a restart or a crash: give every stake back. */
export async function refundInterruptedRounds() {
  const open = await CrashRound.find({ status: { $in: ['betting', 'running'] } }, { _id: 1 }).lean()
  for (const r of open) await bank.refundRound(r._id, 'Round interrupted')
  return open.length
}

// ------------------------------------------------------------------ wiring

let game = null

export const getCrashGame = () => game

async function loadConfig() {
  const { game: doc, settings } = await getPlayableGame(GAME_ID, 'crash')
  return { settings, version: doc.version }
}

/** Starts the round loop and wires it to Socket.io. Returns a stop() function. */
export async function startCrash(io, { autoStart = true } = {}) {
  await refundInterruptedRounds()
  const { settings, version } = await loadConfig()
  const chain = await loadChain(settings)

  game = new CrashGame({
    config: settings,
    version,
    deps: {
      bank,
      chain,
      loadConfig,
      mask: maskName,
      emit: (view) => io?.to(ROOM).emit('crash:state', view),
      emitMine: (userId, bets) => io?.to(`user:${userId}`).emit('crash:mine', { bets }),
      emitSettled: (userId, summary) => io?.to(`user:${userId}`).emit('crash:settled', summary),
      tick: (t) => io?.to(ROOM).emit('crash:tick', t),
      notifyAll: (text) => io?.to(ROOM).emit('crash:notice', { text }),
      onError: (err) => logger.error('crash.error', { message: err.message, stack: err.stack }),
    },
  })

  if (io) io.on('connection', (socket) => attachSocket(socket))
  if (autoStart) await game.start()
  logger.info('crash.ready', { commitment: chain.commitment })

  return async () => {
    const closing = game
    game = null
    await closing?.stop()
  }
}

/**
 * Settled rounds with their revealed seeds. This is the audit trail: with
 * the published commitment, anybody can replay every result from here.
 */
export async function recentCrashRounds(limit = 50) {
  const rounds = await CrashRound.find({ status: 'settled' }, { roundNo: 1, seed: 1, hash: 1, commitment: 1, crashPoint: 1, crashedAt: 1, bets: 1 })
    .sort({ roundNo: -1 })
    .limit(limit)
    .lean()
  return rounds.map((r) => ({
    roundNo: r.roundNo,
    seed: r.seed,
    hash: r.hash,
    commitment: r.commitment ?? null,
    crashPoint: r.crashPoint,
    at: r.crashedAt,
    players: r.bets.length,
    staked: r.bets.reduce((t, b) => t + b.stake, 0),
  }))
}

/**
 * One player's own recent rounds on this table. Read from the ledger of
 * settled rounds, not from anything the browser remembers, so it is the
 * same record an audit would see.
 */
export async function myCrashBets(userId, limit = 30) {
  const rows = await GameRound.find({ user: userId, gameId: GAME_ID }, { stake: 1, win: 1, outcome: 1, createdAt: 1 })
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean()
  return rows.map((r) => ({
    roundNo: r.outcome?.roundNo ?? null,
    slot: r.outcome?.slot ?? 0,
    stake: r.stake,
    payout: r.win,
    cashedAt: r.outcome?.cashedAt ?? null,
    auto: !!r.outcome?.auto,
    crashPoint: r.outcome?.crashPoint ?? null,
    at: r.createdAt,
  }))
}

/**
 * The room's best recent results: the biggest payouts and the highest
 * climbs. Names are masked the same way the live board masks them.
 */
export async function topCrashWins(limit = 20) {
  const rounds = await CrashRound.find(
    { status: 'settled', 'bets.payout': { $gt: 0 } },
    { roundNo: 1, crashPoint: 1, crashedAt: 1, bets: 1 },
  )
    .sort({ roundNo: -1 })
    .limit(400)
    .lean()

  const wins = []
  for (const r of rounds) {
    for (const b of r.bets) {
      if (!b.payout || b.payout <= b.stake) continue
      wins.push({
        roundNo: r.roundNo,
        name: maskName(b.username),
        stake: b.stake,
        payout: b.payout,
        cashedAt: b.cashedAt,
        crashPoint: r.crashPoint,
        at: r.crashedAt,
      })
    }
  }
  wins.sort((a, b) => b.payout - a.payout)
  return wins.slice(0, limit)
}

/** Public, non-secret facts about the running game — safe for any visitor. */
export function crashPublicState() {
  if (!game) return null
  const { commitment, ...rest } = game.view()
  return { commitment, ...rest }
}

// ----------------------------------------------------------------- sockets

const reply = (ack, data) => typeof ack === 'function' && ack(data)
const fail = (ack, err) => {
  if (!(err instanceof CrashError)) logger.error('crash.socket_error', { message: err.message, stack: err.stack })
  reply(ack, {
    ok: false,
    error: { code: err.code ?? 'INTERNAL', message: err instanceof CrashError ? err.message : 'Something went wrong. Please try again.' },
  })
}

function attachSocket(socket) {
  const userId = socket.data.userId ?? null
  let budget = 40 // flood guard: 40 events, refilled every 5 s
  const refill = setInterval(() => (budget = 40), 5000)
  refill.unref?.()

  const guard =
    (handler, needsUser = true) =>
    async (payload = {}, ack) => {
      if (typeof payload === 'function') [payload, ack] = [{}, payload]
      if (budget-- <= 0) return fail(ack, new CrashError('RATE_LIMITED', 'Slow down a little.'))
      if (needsUser && !userId) return fail(ack, new CrashError('UNAUTHORIZED', 'Sign in to play.'))
      if (!game) return fail(ack, new CrashError('CLOSED', 'The game is not running right now.'))
      try {
        reply(ack, { ok: true, ...(await handler(payload ?? {})) })
      } catch (err) {
        fail(ack, err)
      }
    }

  socket.on(
    'crash:watch',
    guard(async () => {
      socket.join(ROOM)
      return { state: game.view(), mine: userId ? game.mine(userId) : [] }
    }, false),
  )

  socket.on(
    'crash:leave',
    guard(async () => {
      socket.leave(ROOM)
      return {}
    }, false),
  )

  socket.on(
    'crash:bet',
    guard(async ({ slot, stake, autoCashOut }) => {
      const user = await User.findById(userId, { username: 1, status: 1 }).lean()
      if (!user || user.status !== 'active') throw new CrashError('FORBIDDEN', 'This account cannot play right now.')
      const bet = await game.placeBet({ id: userId, name: user.username }, { slot, stake, autoCashOut: autoCashOut ?? null })
      return { stake: bet.stake }
    }),
  )

  socket.on(
    'crash:cancel',
    guard(async ({ slot }) => ({ refunded: await game.cancelBet(userId, slot) })),
  )

  socket.on(
    'crash:cashout',
    guard(async ({ slot }) => game.cashOut(userId, slot)),
  )

  socket.on('disconnect', () => clearInterval(refill))
}

export const __test = { GAME_ID, ROOM }
