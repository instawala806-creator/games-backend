import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import request from 'supertest'
import mongoose from 'mongoose'
import { io as connect } from 'socket.io-client'
import { connectDb, disconnectDb } from '../src/config/db.js'
import { createApp } from '../src/app.js'
import { ensureDefaultGames, invalidateGameCache } from '../src/services/gameConfig.service.js'
import { closeRealtime, initRealtime } from '../src/realtime/index.js'
import { bank, getCrashGame, refundInterruptedRounds, startCrash } from '../src/services/crash.service.js'
import { ONE, crashPointFrom, multiplierAt, payoutFor, verifyChainLink } from '../src/games/crash/engine.js'
import { GameConfig } from '../src/models/GameConfig.js'
import { User } from '../src/models/User.js'
import { Transaction } from '../src/models/Transaction.js'
import { GameRound } from '../src/models/GameRound.js'
import { CrashRound } from '../src/models/CrashRound.js'
import { CrashGame } from '../src/games/crash/CrashGame.js'
import { CrashChain } from '../src/models/CrashChain.js'

// The game runs with the clock wound up: a 3 s betting window, a climb that
// doubles five times a second, and a 1 s pause after the bust.
const FAST = { betSeconds: 3, resultSeconds: 1, tickMs: 50, growthRate: 2 }
// Low enough that a test can reach the caps without staking a fortune.
const LIMITS = { maxUserRoundStake: 60_000, maxRoundStake: 120_000 }

const app = createApp()
let server
let url
let stopCrash
let settings
let n = 0
const sockets = []

async function player(balance) {
  n++
  const agent = request.agent(app)
  const reg = await agent
    .post('/api/auth/register')
    .send({ username: `crash_${n}`, email: `crash${n}@example.test`, password: 'Starlit-Night42', acceptTerms: true })
  expect(reg.status).toBe(201)
  if (balance != null) await User.updateOne({ _id: reg.body.user.id }, { $set: { balance } })
  const cookie = reg.headers['set-cookie'].map((x) => x.split(';')[0]).join('; ')
  const socket = connect(url, { path: '/socket.io', transports: ['websocket'], extraHeaders: { cookie }, forceNew: true })
  sockets.push(socket)
  await new Promise((r) => socket.once('connect', r))
  await socket.timeout(5000).emitWithAck('crash:watch', {})
  return { socket, id: reg.body.user.id, agent }
}

const send = (p, event, data) => p.socket.timeout(5000).emitWithAck(event, data)

/**
 * A round of its own, left open in the database the way a killed process
 * would leave one. The live loop is not disturbed by it.
 */
const orphanRound = async (userId, stake) => {
  const roundId = await bank.openRound({ roundNo: 900_000 + n, seed: 'f'.repeat(64), hash: 'e'.repeat(64), crashPoint: 500, version: 1 })
  expect(await bank.debit(userId, stake, { roundId, slot: 0, username: 'orphan', autoCashOut: null })).toBe(true)
  return roundId
}
const balanceOf = async (id) => (await User.findById(id, { balance: 1 }).lean()).balance

/** Resolves with the first broadcast state that matches. */
const until = (p, pred, label = 'state') =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} never matched`)), 12_000)
    const on = (s) => {
      if (!pred(s)) return
      clearTimeout(t)
      p.socket.off('crash:state', on)
      resolve(s)
    }
    p.socket.on('crash:state', on)
  })

/**
 * Waits for a betting window that has just opened, so the whole window is
 * left to bet in, and reports the result the server has already fixed.
 */
async function freshRound(p) {
  await until(p, (s) => s.phase === 'betting', 'betting')
  const { crashPoint, roundNo, seed } = getCrashGame().round
  return { crashPoint, roundNo, seed }
}

/** Keeps opening rounds until one the test can work with comes along. */
async function roundWhere(p, ok) {
  for (let tries = 0; tries < 25; tries++) {
    const round = await freshRound(p)
    if (ok(round)) return round
  }
  throw new Error('no suitable round came up')
}

beforeAll(async () => {
  await connectDb()
  await ensureDefaultGames()
  settings = (await GameConfig.findOne({ gameId: 'crash' }).lean()).settings
  await GameConfig.updateOne({ gameId: 'crash' }, { $set: { settings: { ...settings, ...FAST, ...LIMITS } } })
  settings = { ...settings, ...FAST, ...LIMITS }
  invalidateGameCache('crash')

  server = http.createServer(app)
  const io = initRealtime(server)
  await new Promise((r) => server.listen(0, r))
  url = `http://127.0.0.1:${server.address().port}`
  stopCrash = await startCrash(io)
}, 40_000)

afterAll(async () => {
  await stopCrash?.()
  for (const s of sockets) s.disconnect()
  await closeRealtime()
  await new Promise((r) => server.close(r))
  await mongoose.connection.dropDatabase()
  await disconnectDb()
})

beforeEach(() => {
  n += 0
})

describe('provable fairness', () => {
  it('commits to a chain and derives every crash point from it', async () => {
    const chainDoc = await CrashChain.findOne({ gameId: 'crash' }).lean()
    expect(chainDoc.commitment).toMatch(/^[a-f0-9]{64}$/)

    const p = await player()
    const crashed = await until(p, (s) => s.phase === 'crashed' && s.seed, 'crash')
    expect(crashed.commitment).toBe(chainDoc.commitment)
    expect(crashPointFrom(crashed.seed, settings.salt, settings.houseEdge)).toBe(
      Math.min(crashed.crashPoint, settings.maxMultiplier) === crashed.crashPoint ? crashed.crashPoint : crashed.crashPoint,
    )
    // The published hash is the link back to the round before it.
    expect(verifyChainLink(crashed.seed, crashed.hash)).toBe(true)
  })

  it('hands out the audit trail over HTTP once rounds have settled', async () => {
    const p = await player()
    await until(p, (s) => s.phase === 'crashed' && s.seed, 'crash')
    const res = await request(app).get('/api/games/crash/rounds?limit=5')
    expect(res.status).toBe(200)
    expect(res.body.rounds.length).toBeGreaterThan(0)
    for (const r of res.body.rounds) {
      expect(crashPointFrom(r.seed, settings.salt, settings.houseEdge)).toBe(r.crashPoint)
    }
  })

  it('never reveals the seed while the round can still be bet on', async () => {
    const p = await player()
    const open = await until(p, (s) => s.phase === 'betting', 'betting')
    expect(open.seed).toBeNull()
    expect(open.crashPoint).toBeNull()
  })

  it('serves the public config without the chain secret', async () => {
    const res = await request(app).get('/api/games/crash/config')
    expect(res.status).toBe(200)
    expect(res.body.config.salt).toBe(settings.salt)
    expect(JSON.stringify(res.body)).not.toContain('terminalSeed')
  })
})

describe('betting and cashing out', () => {
  it('takes the stake when the bet lands and pays the climb when it leaves', async () => {
    const p = await player(10_000)
    // Roughly one round in thirty busts the instant it takes off, and there
    // is nothing to cash out of then; try again on the next one.
    let round
    let out
    for (let tries = 0; tries < 8 && !out?.ok; tries++) {
      round = await freshRound(p)
      expect((await send(p, 'crash:bet', { slot: 0, stake: 500 })).ok).toBe(true)
      expect(await balanceOf(p.id)).toBe(9500)
      await until(p, (s) => s.phase === 'running', 'running')
      out = await send(p, 'crash:cashout', { slot: 0 })
      if (!out.ok) {
        expect(out.error.code).toBe('TOO_LATE')
        await until(p, (s) => s.phase === 'crashed', 'crashed')
      }
    }
    expect(out.ok).toBe(true)
    expect(out.multiplier).toBeGreaterThanOrEqual(ONE)
    expect(out.multiplier).toBeLessThan(round.crashPoint)
    expect(out.payout).toBe(payoutFor(500, out.multiplier, settings.maxProfit))
    expect(await balanceOf(p.id)).toBe(9500 + out.payout)

    const history = await GameRound.findOne({ user: p.id, gameId: 'crash' }).sort({ createdAt: -1 }).lean()
    expect(history.stake).toBe(500)
    expect(history.win).toBe(out.payout)
    expect(history.outcome.cashedAt).toBe(out.multiplier)
    expect(history.outcome.crashPoint).toBe(round.crashPoint)

    const types = (await Transaction.find({ user: p.id }).sort({ createdAt: 1 }).lean()).map((t) => t.type)
    expect(types).toContain('bet')
    expect(types).toContain('win')
  }, 60_000)

  it('pays an auto cash-out at exactly its target when the round goes past it', async () => {
    const p = await player(10_000)
    const round = await roundWhere(p, (r) => r.crashPoint >= 200)

    const target = 150 // 1.50×, comfortably under the bust
    expect((await send(p, 'crash:bet', { slot: 0, stake: 1000, autoCashOut: target })).ok).toBe(true)
    await until(p, (s) => s.phase === 'crashed', 'crashed')

    const doc = await CrashRound.findOne({ roundNo: round.roundNo }).lean()
    const mine = doc.bets.find((b) => String(b.user) === p.id)
    expect(mine.cashedAt).toBe(target) // the exact target, not whatever tick caught it
    expect(mine.auto).toBe(true)
    expect(mine.payout).toBe(1500)
    expect(await balanceOf(p.id)).toBe(9000 + 1500)
  }, 60_000)

  it('loses the stake when the auto cash-out sits above the bust', async () => {
    const p = await player(10_000)
    const round = await roundWhere(p, (r) => r.crashPoint <= 400)

    expect((await send(p, 'crash:bet', { slot: 0, stake: 400, autoCashOut: 100_000 })).ok).toBe(true)
    await until(p, (s) => s.phase === 'crashed', 'crashed')

    const doc = await CrashRound.findOne({ roundNo: round.roundNo }).lean()
    const mine = doc.bets.find((b) => String(b.user) === p.id)
    expect(mine.cashedAt).toBeNull()
    expect(mine.payout).toBe(0)
    expect(mine.settled).toBe(true)
    expect(await balanceOf(p.id)).toBe(9600)

    const history = await GameRound.findOne({ user: p.id, requestId: `crash:${round.roundNo}:0` }).lean()
    expect(history.win).toBe(0)
  }, 60_000)

  it('gives the stake back when a bet is cancelled before take-off', async () => {
    const p = await player(10_000)
    await freshRound(p)
    await send(p, 'crash:bet', { slot: 0, stake: 700 })
    expect(await balanceOf(p.id)).toBe(9300)
    const res = await send(p, 'crash:cancel', { slot: 0 })
    expect(res.ok).toBe(true)
    expect(await balanceOf(p.id)).toBe(10_000)
    const refunds = await Transaction.countDocuments({ user: p.id, type: 'refund' })
    expect(refunds).toBe(1)
  })

  it('runs two bet slots independently', async () => {
    const p = await player(10_000)
    await freshRound(p)
    expect((await send(p, 'crash:bet', { slot: 0, stake: 100 })).ok).toBe(true)
    expect((await send(p, 'crash:bet', { slot: 1, stake: 250 })).ok).toBe(true)
    expect(await balanceOf(p.id)).toBe(9650)
    const again = await send(p, 'crash:bet', { slot: 0, stake: 100 })
    expect(again.ok).toBe(false)
    expect(again.error.code).toBe('ALREADY_BET')
  })
})

describe('what the table refuses', () => {
  it('turns away guests, bad stakes, bad slots and silly auto targets', async () => {
    const guest = connect(url, { path: '/socket.io', transports: ['websocket'], forceNew: true })
    sockets.push(guest)
    await new Promise((r) => guest.once('connect', r))
    const asGuest = await guest.timeout(5000).emitWithAck('crash:bet', { slot: 0, stake: 100 })
    expect(asGuest.error.code).toBe('UNAUTHORIZED')

    const p = await player(10_000)
    await freshRound(p)
    expect((await send(p, 'crash:bet', { slot: 0, stake: 1 })).error.code).toBe('BAD_STAKE')
    expect((await send(p, 'crash:bet', { slot: 0, stake: 999_999 })).error.code).toBe('BAD_STAKE')
    expect((await send(p, 'crash:bet', { slot: 9, stake: 100 })).error.code).toBe('BAD_SLOT')
    expect((await send(p, 'crash:bet', { slot: 0, stake: 100, autoCashOut: 100 })).error.code).toBe('BAD_AUTO')
    expect(await balanceOf(p.id)).toBe(10_000)
  })

  it('refuses a bet bigger than the balance', async () => {
    const p = await player(120)
    await freshRound(p)
    const res = await send(p, 'crash:bet', { slot: 0, stake: 5000 })
    expect(res.error.code).toBe('INSUFFICIENT_FUNDS')
    expect(await balanceOf(p.id)).toBe(120)
  })

  it('closes betting once the round is in the air, and cashing out after the bust', async () => {
    const p = await player(10_000)
    await until(p, (s) => s.phase === 'running', 'running')
    expect((await send(p, 'crash:bet', { slot: 0, stake: 100 })).error.code).toBe('BETS_CLOSED')

    await until(p, (s) => s.phase === 'crashed', 'crashed')
    const late = await send(p, 'crash:cashout', { slot: 0 })
    expect(late.ok).toBe(false)
    expect(['NOT_RUNNING', 'NO_BET']).toContain(late.error.code)
    expect(await balanceOf(p.id)).toBe(10_000)
  })

  it('will not cash out a slot with no bet in it', async () => {
    const p = await player(10_000)
    await until(p, (s) => s.phase === 'running', 'running')
    expect((await send(p, 'crash:cashout', { slot: 1 })).error.code).toBe('NO_BET')
  })
})

describe('a socket that cannot carry the session cookie', () => {
  // In production the site and the socket server sit on different hosts
  // (Vercel in front, Render behind), so the browser sends no session cookie
  // with the connection and the table used to see every player as a guest.
  // The page fetches a short-lived ticket over the API instead.
  const sessionOf = (s) => new Promise((r) => s.once('session', r))
  const openSocket = (opts = {}) => {
    const s = connect(url, { path: '/socket.io', transports: ['websocket'], forceNew: true, ...opts })
    sockets.push(s)
    return s
  }

  it('is a guest with no ticket and the player with one', async () => {
    n++
    const agent = request.agent(app)
    const reg = await agent
      .post('/api/auth/register')
      .send({ username: `ticket_${n}`, email: `ticket${n}@example.test`, password: 'Starlit-Night42', acceptTerms: true })
    expect(reg.status).toBe(201)
    await User.updateOne({ _id: reg.body.user.id }, { $set: { balance: 10_000 } })

    const guest = openSocket()
    const guestSession = sessionOf(guest)
    await new Promise((r) => guest.once('connect', r))
    expect(await guestSession).toEqual({ signedIn: false })
    await guest.timeout(5000).emitWithAck('crash:watch', {})
    const refused = await guest.timeout(5000).emitWithAck('crash:bet', { slot: 0, stake: 100 })
    expect(refused).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })

    const ticketRes = await agent.post('/api/auth/socket-ticket').send({})
    expect(ticketRes.status).toBe(200)
    expect(ticketRes.body.expiresIn).toBeGreaterThan(0)

    const socket = openSocket({ auth: { token: ticketRes.body.ticket } })
    const known = sessionOf(socket)
    await new Promise((r) => socket.once('connect', r))
    expect(await known).toEqual({ signedIn: true })

    const p = { socket, id: reg.body.user.id }
    await socket.timeout(5000).emitWithAck('crash:watch', {})
    await freshRound(p)
    expect((await send(p, 'crash:bet', { slot: 0, stake: 500 })).ok).toBe(true)
    expect(await balanceOf(p.id)).toBe(9_500)
  })

  it('treats a forged or worn-out ticket as a visitor, not an error', async () => {
    const socket = openSocket({ auth: { token: 'not.a.real.ticket' } })
    const session = sessionOf(socket)
    await new Promise((r) => socket.once('connect', r))
    expect(await session).toEqual({ signedIn: false })
  })

  it('refuses a socket ticket offered as a session cookie', async () => {
    n++
    const agent = request.agent(app)
    const reg = await agent
      .post('/api/auth/register')
      .send({ username: `ticket_${n}`, email: `ticket${n}@example.test`, password: 'Starlit-Night42', acceptTerms: true })
    expect(reg.status).toBe(201)
    const { body } = await agent.post('/api/auth/socket-ticket').send({})
    const res = await request(app).get('/api/auth/me').set('Cookie', `ng_session=${body.ticket}`)
    expect(res.status).toBe(401)
  })

  it('asks a visitor to sign in before handing out a ticket', async () => {
    const res = await request(app).post('/api/auth/socket-ticket').send({})
    expect(res.status).toBe(401)
  })
})

describe('the clock everyone shares', () => {
  it('broadcasts a climb that matches the formula the client is given', async () => {
    const p = await player(10_000)
    // Long enough for several ticks: at this growth rate 1.50× is about a
    // fifth of a second, and ticks come every 50 ms.
    await roundWhere(p, (r) => r.crashPoint >= 150)
    const ticks = []
    p.socket.on('crash:tick', (t) => ticks.push(t))
    const flying = await until(p, (s) => s.phase === 'running', 'running')
    await until(p, (s) => s.phase === 'crashed', 'crashed')

    expect(ticks.length).toBeGreaterThan(1)
    for (const t of ticks) {
      // Every client redraws the curve from startedAt with the same formula,
      // so a tick must be what that formula says for the moment it was sent.
      expect(t.multiplier).toBe(multiplierAt(t.at - flying.startedAt, FAST.growthRate))
    }
    expect(ticks.at(-1).multiplier).toBeGreaterThan(ticks[0].multiplier)
  }, 60_000)
})

describe('when something goes wrong', () => {
  it('refunds every open stake on restart', async () => {
    const p = await player(10_000)
    const roundId = await orphanRound(p.id, 800)
    expect(await balanceOf(p.id)).toBe(9200)

    const refunded = await refundInterruptedRounds()
    expect(refunded).toBeGreaterThan(0)
    expect(await balanceOf(p.id)).toBe(10_000)
    expect((await CrashRound.findById(roundId).lean()).status).toBe('void')
  })

  it('refunds a bet exactly once, however often recovery runs', async () => {
    const p = await player(10_000)
    const roundId = await orphanRound(p.id, 300)
    await bank.refundRound(roundId, 'first')
    await bank.refundRound(roundId, 'second')
    await refundInterruptedRounds()
    expect(await balanceOf(p.id)).toBe(10_000)
    expect(await Transaction.countDocuments({ user: p.id, type: 'refund' })).toBe(1)
  })
})

describe('table risk limits', () => {
  it('stops one player from going past their own cap for a round', async () => {
    const p = await player(500_000)
    await freshRound(p)
    // The cap is 60,000 and the table's biggest single bet is 50,000.
    expect((await send(p, 'crash:bet', { slot: 0, stake: 50_000 })).ok).toBe(true)
    const over = await send(p, 'crash:bet', { slot: 1, stake: 20_000 })
    expect(over.ok).toBe(false)
    expect(over.error.code).toBe('PLAYER_LIMIT')
    expect(over.error.message).toContain('10000')
    // What does fit is still accepted.
    expect((await send(p, 'crash:bet', { slot: 1, stake: 10_000 })).ok).toBe(true)
    expect(await balanceOf(p.id)).toBe(440_000)
  }, 60_000)

  it('stops the board as a whole from going past the table cap', async () => {
    const a = await player(500_000)
    const b = await player(500_000)
    const c = await player(500_000)
    await freshRound(a)
    for (const who of [a, b]) {
      expect((await send(who, 'crash:bet', { slot: 0, stake: 50_000 })).ok).toBe(true)
      expect((await send(who, 'crash:bet', { slot: 1, stake: 10_000 })).ok).toBe(true)
    }
    // 120,000 is on the board: the table is full.
    const over = await send(c, 'crash:bet', { slot: 0, stake: 10 })
    expect(over.ok).toBe(false)
    expect(over.error.code).toBe('TABLE_LIMIT')
    expect(await balanceOf(c.id)).toBe(500_000)

    const state = getCrashGame().view()
    expect(state.totals.staked).toBe(120_000)
    expect(state.totals.tableRoom).toBe(0)
  }, 60_000)
})

describe("the room's own numbers", () => {
  it('reports how the recent rounds fell, without claiming it predicts anything', async () => {
    const p = await player()
    const s = await until(p, (x) => (x.stats?.rounds ?? 0) >= 2, 'stats')
    const { bands, rounds, average, best } = s.stats
    expect(bands.low + bands.mid + bands.high).toBe(rounds)
    expect(average).toBeGreaterThanOrEqual(ONE)
    expect(best.crashPoint).toBeGreaterThanOrEqual(ONE)
  }, 60_000)

  it('lists a player their own settled rounds, and nobody else', async () => {
    const mine = await player(10_000)
    const other = await player(10_000)
    await freshRound(mine)
    await send(mine, 'crash:bet', { slot: 0, stake: 200 })
    await send(other, 'crash:bet', { slot: 0, stake: 700 })
    await until(mine, (s) => s.phase === 'crashed', 'crashed')
    await until(mine, (s) => s.phase === 'betting', 'next')

    const res = await mine.agent.get('/api/games/crash/mine?limit=10')
    expect(res.status).toBe(200)
    expect(res.body.bets.length).toBe(1)
    expect(res.body.bets[0].stake).toBe(200)
    expect(res.body.bets[0].crashPoint).toBeGreaterThanOrEqual(ONE)

    const guest = await request(app).get('/api/games/crash/mine')
    expect(guest.status).toBe(401)
  }, 60_000)

  it('ranks the biggest recent payouts with names masked', async () => {
    const p = await player(50_000)
    // Cash out early and often: any win at all is enough to rank.
    for (let i = 0; i < 6; i++) {
      await freshRound(p)
      await send(p, 'crash:bet', { slot: 0, stake: 1000 })
      await until(p, (s) => s.phase === 'running', 'running')
      const out = await send(p, 'crash:cashout', { slot: 0 })
      await until(p, (s) => s.phase === 'crashed', 'crashed')
      if (out.ok) break
    }
    const res = await request(app).get('/api/games/crash/top?limit=5')
    expect(res.status).toBe(200)
    expect(res.body.wins.length).toBeGreaterThan(0)
    const top = res.body.wins[0]
    expect(top.payout).toBeGreaterThan(top.stake)
    expect(top.name).toMatch(/\*/) // masked, never the whole username
  }, 90_000)
})

describe('closing the table', () => {
  it('voids the round in the air and hands every stake back', async () => {
    const p = await player(10_000)

    // A table of its own, on the same bank, so shutting it down proves the
    // real code path without closing the one the other tests are playing.
    let roundNo = 950_000 + n
    const side = new CrashGame({
      config: settings,
      version: 1,
      deps: {
        bank,
        chain: {
          commitment: 'c'.repeat(64),
          next: async () => ({ roundNo: roundNo++, seed: 'a'.repeat(64), hash: 'b'.repeat(64) }),
        },
        mask: (x) => x,
        emit: () => {},
        emitMine: () => {},
      },
    })
    await side.start()
    await side.placeBet({ id: p.id, name: 'closer' }, { slot: 0, stake: 1500 })
    expect(await balanceOf(p.id)).toBe(8500)
    const roundId = side.round.id

    await side.stop()

    expect(await balanceOf(p.id)).toBe(10_000)
    expect((await CrashRound.findById(roundId).lean()).status).toBe('void')
    const last = await Transaction.findOne({ user: p.id, type: 'refund' }).sort({ createdAt: -1 }).lean()
    expect(last.note).toBe('Table closed')
  }, 30_000)
})
