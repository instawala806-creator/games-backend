import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import mongoose from 'mongoose'
import { randomUUID } from 'node:crypto'
import { connectDb, disconnectDb } from '../src/config/db.js'
import { createApp } from '../src/app.js'
import { ensureDefaultGames, invalidateGameCache } from '../src/services/gameConfig.service.js'
import { User } from '../src/models/User.js'
import { GameRound } from '../src/models/GameRound.js'
import { Transaction } from '../src/models/Transaction.js'
import { GameConfig } from '../src/models/GameConfig.js'
import { MAX_FAILED_LOGINS } from '../src/services/auth.service.js'
import { proveField, signUpPlayer, uniqueIdentity } from './helpers/auth.js'

const PW = 'Starlit-Night42'

const app = createApp()

/** Posts the whole sign-up form with both fields properly confirmed. */
async function signUpWith(who) {
  const agent = request.agent(app)
  return request(app).post('/api/auth/signup').send({
    ...who,
    emailProof: await proveField(agent, 'email', who.email),
    phoneProof: await proveField(agent, 'phone', who.phone),
    acceptTerms: true,
  })
}
let n = 0

async function newPlayer() {
  n++
  const { agent, user, identity } = await signUpPlayer(app, { prefix: 'player', password: PW })
  return { agent, user, identity }
}
const spinReq = (agent, bet = 100, requestId = randomUUID()) => agent.post('/api/games/slot/spin').send({ bet, requestId })

beforeAll(async () => {
  if (!process.env.MONGODB_DB?.endsWith('_test')) throw new Error('Refusing to run: MONGODB_DB must end in _test')
  await connectDb()
  await mongoose.connection.dropDatabase()
  // Dropping the database removed the indexes connectDb() built; rebuild them.
  await Promise.all(Object.values(mongoose.models).map((m) => m.createIndexes()))
})
beforeEach(async () => {
  await GameConfig.deleteMany({})
  await ensureDefaultGames()
  invalidateGameCache()
})
afterAll(async () => {
  await mongoose.connection.dropDatabase()
  await disconnectDb()
})

describe('auth', () => {
  it('registers with welcome coins and a ledger entry', async () => {
    const { agent, user } = await newPlayer()
    expect(user.balance).toBe(10000)
    expect(user).not.toHaveProperty('passwordHash')
    const me = await agent.get('/api/auth/me')
    expect(me.body.user.id).toBe(user.id)
    const tx = await Transaction.find({ user: user.id })
    expect(tx.map((t) => t.type)).toEqual(['signup_bonus'])
  })

  it('validates input and rejects duplicates', async () => {
    const bad = await request(app).post('/api/auth/signup').send({ username: 'a', email: 'nope', password: 'short' })
    expect(bad.status).toBe(400)
    expect(Object.keys(bad.body.error.fields).sort()).toEqual([
      'acceptTerms',
      'email',
      'emailProof',
      'phone',
      'phoneProof',
      'username',
    ])

    const { identity } = await newPlayer()
    const dupEmail = await signUpWith({ ...uniqueIdentity('other'), email: identity.email })
    expect(dupEmail.status).toBe(409)
    expect(dupEmail.body.error.code).toBe('EMAIL_TAKEN')

    const dupPhone = await signUpWith({ ...uniqueIdentity('other'), phone: identity.phone })
    expect(dupPhone.status).toBe(409)
    expect(dupPhone.body.error.code).toBe('PHONE_TAKEN')
  })

  it('logs in, rejects a wrong password with a generic message, and logs out', async () => {
    const { user } = await newPlayer()
    const wrong = await request(app).post('/api/auth/login').send({ identifier: user.email, password: 'WrongPass1' })
    expect(wrong.status).toBe(401)
    const unknown = await request(app).post('/api/auth/login').send({ identifier: 'ghost@example.test', password: 'WrongPass1' })
    expect(unknown.body.error.message).toBe(wrong.body.error.message)

    const agent = request.agent(app)
    const ok = await agent.post('/api/auth/login').send({ identifier: user.email.toUpperCase(), password: PW })
    expect(ok.status).toBe(200)
    expect(ok.headers['set-cookie'][0]).toMatch(/HttpOnly/i)
    await agent.post('/api/auth/logout').send({})
    expect((await agent.get('/api/auth/me')).status).toBe(401)
  })

  it('signs in with a username too', async () => {
    const { user } = await newPlayer()
    const res = await request(app).post('/api/auth/login').send({ identifier: user.username.toUpperCase(), password: PW })
    expect(res.status).toBe(200)
    expect(res.body.user.id).toBe(user.id)
  })

  it('rejects weak and common passwords', async () => {
    for (const password of ['Short1a', 'alllowercase12', 'Password123', 'Aaaaaaaaaa11', 'Player_zz9Abc']) {
      const res = await request(app).post('/api/auth/signup').send({
        username: 'player_zz9',
        email: 'weak@example.test',
        phone: '9876543210',
        password,
        emailProof: 'x'.repeat(20),
        phoneProof: 'x'.repeat(20),
        acceptTerms: true,
      })
      expect(res.status, password).toBe(400)
      expect(res.body.error.fields.password, password).toBeTruthy()
    }
  })

  it(`locks the account after ${MAX_FAILED_LOGINS} wrong passwords, even with the right one`, async () => {
    const { user } = await newPlayer()
    let last
    for (let i = 0; i < MAX_FAILED_LOGINS; i++) {
      last = await request(app).post('/api/auth/login').send({ identifier: user.email, password: 'Wrong-Pass-99' })
    }
    expect(last.status).toBe(429)
    expect(last.body.error.code).toBe('ACCOUNT_LOCKED')
    const right = await request(app).post('/api/auth/login').send({ identifier: user.email, password: PW })
    expect(right.status).toBe(429)
    // Lock expires.
    await User.updateOne({ _id: user.id }, { lockUntil: new Date(Date.now() - 1000) })
    expect((await request(app).post('/api/auth/login').send({ identifier: user.email, password: PW })).status).toBe(200)
  })

  it('changing the password signs out other devices but keeps this one', async () => {
    const { agent, user } = await newPlayer()
    const other = request.agent(app)
    await other.post('/api/auth/login').send({ identifier: user.email, password: PW })
    expect((await other.get('/api/auth/me')).status).toBe(200)

    const wrong = await agent.post('/api/auth/change-password').send({ currentPassword: 'nope', newPassword: 'Another-Night77' })
    expect(wrong.body.error.code).toBe('WRONG_PASSWORD')
    const weak = await agent.post('/api/auth/change-password').send({ currentPassword: PW, newPassword: 'weak' })
    expect(weak.status).toBe(400)

    const ok = await agent.post('/api/auth/change-password').send({ currentPassword: PW, newPassword: 'Another-Night77' })
    expect(ok.status).toBe(200)
    expect((await agent.get('/api/auth/me')).status).toBe(200)
    const kicked = await other.get('/api/auth/me')
    expect(kicked.status).toBe(401)
    expect(kicked.body.error.message).toMatch(/session has ended/)
    expect((await request(app).post('/api/auth/login').send({ identifier: user.email, password: 'Another-Night77' })).status).toBe(200)
  })

  it('"sign out everywhere" ends every session', async () => {
    const { agent, user } = await newPlayer()
    const other = request.agent(app)
    await other.post('/api/auth/login').send({ identifier: user.email, password: PW })
    expect((await agent.post('/api/auth/logout-all').send({})).status).toBe(204)
    expect((await agent.get('/api/auth/me')).status).toBe(401)
    expect((await other.get('/api/auth/me')).status).toBe(401)
  })

  it('blocks suspended accounts immediately', async () => {
    const { agent, user } = await newPlayer()
    await User.updateOne({ _id: user.id }, { status: 'suspended' })
    expect((await agent.get('/api/auth/me')).status).toBe(403)
  })
})

describe('slot spin', () => {
  it('requires sign-in and JSON', async () => {
    expect((await spinReq(request(app))).status).toBe(401)
    const { agent } = await newPlayer()
    const form = await agent.post('/api/games/slot/spin').type('form').send('bet=100')
    expect(form.status).toBe(415)
  })

  it('settles a spin on the server and records round + ledger', async () => {
    const { agent, user } = await newPlayer()
    const res = await spinReq(agent, 100)
    expect(res.status).toBe(200)
    const { round, balance } = res.body
    expect(round.grid).toHaveLength(3)
    expect(balance).toBe(10000 - 100 + round.win)

    const dbUser = await User.findById(user.id)
    expect(dbUser.balance).toBe(balance)
    const saved = await GameRound.findById(round.id)
    expect(saved).toMatchObject({ stake: 100, cost: 100, win: round.win, balanceBefore: 10000, balanceAfter: balance })
    const tx = await Transaction.find({ user: user.id, round: round.id })
    expect(tx.reduce((s, t) => s + t.amount, 0)).toBe(round.win - 100)
  })

  it('ignores any outcome or balance the client tries to send', async () => {
    const { agent } = await newPlayer()
    const res = await agent
      .post('/api/games/slot/spin')
      .send({ bet: 10, requestId: randomUUID(), win: 999999, balance: 999999, grid: [['wild']] })
    expect(res.status).toBe(200)
    expect(res.body.balance).toBeLessThan(10000 + 10 * 25000)
  })

  it('rejects bets not in the config and bets larger than the balance', async () => {
    const { agent, user } = await newPlayer()
    expect((await spinReq(agent, 7)).body.error.code).toBe('INVALID_BET')
    await User.updateOne({ _id: user.id }, { balance: 50 })
    const res = await spinReq(agent, 100)
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INSUFFICIENT_BALANCE')
    expect((await User.findById(user.id)).balance).toBe(50)
  })

  it('is idempotent: retrying a requestId returns the same round and charges once', async () => {
    const { agent, user } = await newPlayer()
    const id = randomUUID()
    const first = await spinReq(agent, 100, id)
    const second = await spinReq(agent, 100, id)
    expect(second.body.round.id).toBe(first.body.round.id)
    expect(second.body.replayed).toBe(true)
    expect(await GameRound.countDocuments({ user: user.id })).toBe(1)
    expect((await User.findById(user.id)).balance).toBe(first.body.balance)
  })

  it('never double-spends under concurrent spins; balance always reconciles with the ledger', async () => {
    const { agent, user } = await newPlayer()
    const results = await Promise.all(Array.from({ length: 12 }, () => spinReq(agent, 100)))
    const statuses = results.map((r) => r.status)
    expect(statuses.every((s) => s === 200 || s === 409)).toBe(true)
    expect(statuses).toContain(200)

    const rounds = await GameRound.find({ user: user.id })
    expect(rounds.length).toBe(statuses.filter((s) => s === 200).length)
    const dbUser = await User.findById(user.id)
    const net = rounds.reduce((s, r) => s + r.win - r.cost, 0)
    expect(dbUser.balance).toBe(10000 + net)
    const ledger = await Transaction.find({ user: user.id })
    expect(ledger.reduce((s, t) => s + t.amount, 0)).toBe(dbUser.balance)
  })

  it('plays free spins at the locked stake without charging', async () => {
    const { agent, user } = await newPlayer()
    await User.updateOne({ _id: user.id }, { slotFreeSpins: { remaining: 2, bet: 200, totalWin: 0, awardedTotal: 10 } })
    const res = await spinReq(agent, 10)
    expect(res.status).toBe(200)
    expect(res.body.round).toMatchObject({ isFreeSpin: true, stake: 200, cost: 0 })
    expect(res.body.balance).toBe(10000 + res.body.round.win)
    expect(res.body.freeSpins.remaining).toBeGreaterThanOrEqual(1)

    const session = await agent.get('/api/games/slot/session')
    expect(session.body.freeSpins.remaining).toBe(res.body.freeSpins.remaining)
  })

  it('refuses spins while the game is disabled', async () => {
    const { agent } = await newPlayer()
    await GameConfig.updateOne({ gameId: 'slot' }, { enabled: false })
    invalidateGameCache()
    const res = await spinReq(agent)
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('GAME_DISABLED')
  })
})

describe('public game data and history', () => {
  it('lists games and serves the slot config without reel strips', async () => {
    const games = await request(app).get('/api/games')
    expect(games.body.games.find((g) => g.id === 'slot')).toMatchObject({ enabled: true, status: 'available' })
    const cfg = await request(app).get('/api/games/slot/config')
    expect(cfg.body.config.paylines).toHaveLength(10)
    expect(cfg.body.config.reels).toBe(5)
    expect(JSON.stringify(cfg.body)).not.toMatch(/"reels":\[\[/)
  })

  it('returns paged history and wallet for the signed-in user only', async () => {
    const a = await newPlayer()
    const b = await newPlayer()
    for (let i = 0; i < 3; i++) await spinReq(a.agent, 10)
    await spinReq(b.agent, 10)
    const hist = await a.agent.get('/api/history?limit=2')
    expect(hist.body.total).toBe(3)
    expect(hist.body.rounds).toHaveLength(2)
    const wallet = await a.agent.get('/api/wallet')
    expect(wallet.body.balance).toBe((await User.findById(a.user.id)).balance)
    expect(wallet.body.transactions.at(-1).type).toBe('signup_bonus')
  })
})

describe('roulette', () => {
  const play = (agent, bets, requestId = randomUUID()) => agent.post('/api/games/roulette/spin').send({ bets, requestId })

  it('publishes its config and is playable', async () => {
    const res = await request(app).get('/api/games/roulette/config')
    expect(res.status).toBe(200)
    expect(res.body.config).toMatchObject({ variant: 'european', enabled: true })
    const list = await request(app).get('/api/games')
    expect(list.body.games.find((g) => g.id === 'roulette').status).toBe('available')
  })

  it('upgrades an old "coming soon" placeholder to the real game', async () => {
    await GameConfig.updateOne({ gameId: 'roulette' }, { $set: { settings: {}, enabled: false, status: 'coming-soon' } })
    await ensureDefaultGames()
    const doc = await GameConfig.findOne({ gameId: 'roulette' }).lean()
    expect(doc.enabled).toBe(true)
    expect(doc.settings.variant).toBe('european')
  })

  it('settles bets server-side and keeps the ledger in step', async () => {
    const { agent, user } = await newPlayer()
    const bets = [{ key: 'red', amount: 100 }, { key: 'straight:17', amount: 10 }, { key: 'dozen:1', amount: 50 }]
    const res = await play(agent, bets)
    expect(res.status).toBe(200)
    const { round, balance } = res.body
    expect(round.number).toBeGreaterThanOrEqual(0)
    expect(round.number).toBeLessThanOrEqual(36)
    expect(round.stake).toBe(160)
    const expectedWin = round.bets.reduce((s, b) => s + b.win, 0)
    expect(round.win).toBe(expectedWin)
    expect(balance).toBe(10000 - 160 + round.win)
    const tx = await Transaction.find({ user: user.id })
    expect(tx.reduce((s, t) => s + t.amount, 0)).toBe(balance)
    const session = await agent.get('/api/games/roulette/session')
    expect(session.body.recent[0]).toBe(round.number)
  })

  it('ignores anything the client says about the outcome', async () => {
    const { agent } = await newPlayer()
    const res = await agent
      .post('/api/games/roulette/spin')
      .send({ bets: [{ key: 'straight:7', amount: 10, win: 999999 }], requestId: randomUUID(), number: 7, win: 999999 })
    expect(res.status).toBe(200)
    expect(res.body.round.win).toBe(res.body.round.number === 7 ? 360 : 0)
  })

  it('rejects invalid bets, limits and unaffordable totals', async () => {
    const { agent } = await newPlayer()
    expect((await play(agent, [{ key: 'split:3-4', amount: 10 }])).body.error.code).toBe('INVALID_BET')
    expect((await play(agent, [{ key: 'straight:7', amount: 5000 }])).body.error.code).toBe('BET_LIMIT')
    expect((await play(agent, [{ key: 'red', amount: 15000 }])).body.error.code).toBe('INSUFFICIENT_BALANCE')
    expect((await play(agent, [])).status).toBe(400)
    const me = await agent.get('/api/auth/me')
    expect(me.body.user.balance).toBe(10000)
  })

  it('is idempotent per requestId', async () => {
    const { agent } = await newPlayer()
    const id = randomUUID()
    const a = await play(agent, [{ key: 'black', amount: 100 }], id)
    const b = await play(agent, [{ key: 'black', amount: 100 }], id)
    expect(b.body.replayed).toBe(true)
    expect(b.body.round.id).toBe(a.body.round.id)
    expect(await GameRound.countDocuments({ requestId: id })).toBe(1)
    // The same id can't be reused for the slot either.
    expect((await spinReq(agent, 100, id)).body.error.code).toBe('DUPLICATE_REQUEST')
  })

  it('stays consistent under concurrent spins', async () => {
    const { agent, user } = await newPlayer()
    const results = await Promise.all(Array.from({ length: 10 }, () => play(agent, [{ key: 'odd', amount: 100 }])))
    const ok = results.filter((r) => r.status === 200)
    expect(ok.length).toBeGreaterThan(0)
    results.filter((r) => r.status !== 200).forEach((r) => expect(r.body.error.code).toBe('SPIN_IN_PROGRESS'))
    const fresh = await User.findById(user.id).lean()
    const tx = await Transaction.find({ user: user.id }).lean()
    expect(tx.reduce((s, t) => s + t.amount, 0)).toBe(fresh.balance)
    expect(await GameRound.countDocuments({ user: user.id })).toBe(ok.length)
  })

  it('refuses play when the game is closed', async () => {
    const { agent } = await newPlayer()
    await GameConfig.updateOne({ gameId: 'roulette' }, { enabled: false })
    invalidateGameCache()
    expect((await play(agent, [{ key: 'red', amount: 100 }])).body.error.code).toBe('GAME_DISABLED')
  })
})

describe('blackjack', () => {
  const dealReq = (agent, body) => agent.post('/api/games/blackjack/deal').send({ requestId: randomUUID(), ...body })
  const act = (agent, round, action, requestId = randomUUID()) =>
    agent.post('/api/games/blackjack/action').send({ roundId: round.id, seq: round.seq, action, requestId })
  // Deals until a round is still open (about 1 in 20 deals ends at once on a natural).
  async function openRound(agent, body = { bet: 100 }) {
    for (;;) {
      const res = await dealReq(agent, body)
      expect(res.status).toBe(200)
      if (res.body.round.phase !== 'settled') return res.body
    }
  }
  const finish = async (agent, round) => {
    while (round.phase !== 'settled') {
      const move = round.phase === 'insurance' ? 'no-insurance' : 'stand'
      const res = await act(agent, round, move)
      expect(res.status).toBe(200)
      round = res.body.round
    }
    return round
  }

  it('publishes its rules and is playable', async () => {
    const res = await request(app).get('/api/games/blackjack/config')
    expect(res.status).toBe(200)
    expect(res.body.config).toMatchObject({ enabled: true, decks: 6, blackjackPays: 1.5, dealerHitsSoft17: false })
    const list = await request(app).get('/api/games')
    expect(list.body.games.find((g) => g.id === 'blackjack').status).toBe('available')
  })

  it('plays a full round with the ledger in step and the hole card hidden', async () => {
    const { agent, user } = await newPlayer()
    const dealt = await openRound(agent, { bet: 100, side: { pairs: 10, threes: 10 } })
    expect(dealt.round.dealer.cards[1]).toBeNull()
    expect(JSON.stringify(dealt)).not.toMatch(/shoe/)
    const session = await agent.get('/api/games/blackjack/session')
    expect(session.body.round.id).toBe(dealt.round.id) // resumes after a refresh
    const round = await finish(agent, dealt.round)
    expect(round.dealer.cards.every(Boolean)).toBe(true)
    const me = await agent.get('/api/auth/me')
    const tx = await Transaction.find({ user: user.id })
    expect(tx.reduce((s, t) => s + t.amount, 0)).toBe(me.body.user.balance)
    // openRound may have dealt (and settled) a few naturals first, so count from this deal.
    expect(me.body.user.balance).toBe(dealt.balance - (round.wagered - dealt.round.wagered) + round.returned)
    const after = await agent.get('/api/games/blackjack/session')
    expect(after.body.round).toBeNull()
    expect(after.body.recent[0].wagered).toBe(round.wagered)
  })

  it('allows one open hand, rejects stale or illegal moves and replays a repeated request', async () => {
    const { agent } = await newPlayer()
    const { round } = await openRound(agent)
    expect((await dealReq(agent, { bet: 100 })).body.error.code).toBe('ROUND_IN_PROGRESS')
    expect((await act(agent, { ...round, seq: round.seq + 5 }, 'stand')).body.error.code).toBe('STALE_ROUND')
    const illegal = round.phase === 'insurance' ? 'hit' : 'insurance'
    expect((await act(agent, round, illegal)).body.error.code).toBe('ILLEGAL_ACTION')
    const move = round.phase === 'insurance' ? 'no-insurance' : 'stand'
    const id = randomUUID()
    const first = await act(agent, round, move, id)
    const again = await act(agent, round, move, id)
    expect(again.body.replayed).toBe(true)
    expect(again.body.round.seq).toBe(first.body.round.seq)
  })

  it('checks table limits and the balance', async () => {
    const { agent, user } = await newPlayer()
    expect((await dealReq(agent, { bet: 5 })).body.error.code).toBe('INVALID_BET')
    expect((await dealReq(agent, { bet: 105 })).body.error.code).toBe('INVALID_BET')
    expect((await dealReq(agent, { bet: 100, side: { pairs: 600 } })).body.error.code).toBe('INVALID_SIDE_BET')
    await User.updateOne({ _id: user.id }, { $set: { balance: 50 } })
    expect((await dealReq(agent, { bet: 100 })).body.error.code).toBe('INSUFFICIENT_BALANCE')
    expect((await request(app).post('/api/games/blackjack/deal').send({ bet: 100, requestId: randomUUID() })).status).toBe(401)
  })
})
