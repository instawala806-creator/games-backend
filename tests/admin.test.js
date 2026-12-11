import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import mongoose from 'mongoose'
import { connectDb, disconnectDb } from '../src/config/db.js'
import { createApp } from '../src/app.js'
import { ensureDefaultGames, getPlayableGame, invalidateGameCache } from '../src/services/gameConfig.service.js'
import { syncAdminsFromEnv } from '../src/services/admin.service.js'
import { User } from '../src/models/User.js'
import { Transaction } from '../src/models/Transaction.js'
import { GameRound } from '../src/models/GameRound.js'
import { AuditLog } from '../src/models/AuditLog.js'
import { GameConfig } from '../src/models/GameConfig.js'

const app = createApp()
let n = 0

/** A registered account, signed in, with an agent that keeps its cookie. */
async function account({ admin = false, balance } = {}) {
  n++
  const agent = request.agent(app)
  const email = `admin_t${n}@example.test`
  const reg = await agent
    .post('/api/auth/register')
    .send({ username: `admin_t${n}`, email, password: 'Starlit-Night42', acceptTerms: true })
  expect(reg.status).toBe(201)
  const id = reg.body.user.id
  if (balance != null) await User.updateOne({ _id: id }, { $set: { balance } })
  if (admin) {
    await User.updateOne({ _id: id }, { $set: { role: 'admin' } })
    // The role is read fresh on each request, but a sign-in keeps it simple.
    await agent.post('/api/auth/login').send({ identifier: email, password: 'Starlit-Night42' })
  }
  return { agent, id, email }
}

beforeAll(async () => {
  await connectDb()
  await ensureDefaultGames()
})

afterAll(async () => {
  await mongoose.connection.dropDatabase()
  await disconnectDb()
})

describe('who may reach the panel', () => {
  it('turns away a visitor who is not signed in', async () => {
    const res = await request(app).get('/api/admin/overview')
    expect(res.status).toBe(401)
  })

  it('turns away a signed-in player who is not an admin', async () => {
    const player = await account()
    for (const path of ['/api/admin/overview', '/api/admin/users', '/api/admin/games', '/api/admin/activity']) {
      const res = await player.agent.get(path)
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('FORBIDDEN')
    }
    const write = await player.agent.post(`/api/admin/users/${player.id}/adjust`).send({ amount: 1_000_000, note: 'mine now' })
    expect(write.status).toBe(403)
    expect((await User.findById(player.id).lean()).balance).toBe(10_000)
  })

  it('lets an admin in', async () => {
    const boss = await account({ admin: true })
    const res = await boss.agent.get('/api/admin/overview')
    expect(res.status).toBe(200)
    expect(res.body.players.total).toBeGreaterThan(0)
  })

  it('drops a session the moment the role is taken away', async () => {
    const boss = await account({ admin: true })
    const other = await account({ admin: true })
    expect((await other.agent.get('/api/admin/users')).status).toBe(200)

    const demote = await boss.agent.patch(`/api/admin/users/${other.id}`).send({ role: 'user' })
    expect(demote.status).toBe(200)
    // tokenVersion moved, so the cookie they still hold is no longer valid.
    expect((await other.agent.get('/api/admin/users')).status).toBe(401)
  })

  it('promotes only the accounts named in the environment', async () => {
    const a = await account()
    const b = await account()
    const promoted = await syncAdminsFromEnv([a.email])
    expect(promoted).toContain(a.email)
    expect((await User.findById(a.id).lean()).role).toBe('admin')
    expect((await User.findById(b.id).lean()).role).toBe('user')
  })
})

describe('the operator cannot lock themselves out', () => {
  it('refuses to suspend their own account', async () => {
    const boss = await account({ admin: true })
    const res = await boss.agent.patch(`/api/admin/users/${boss.id}`).send({ status: 'suspended' })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('SELF_LOCKOUT')
    expect((await User.findById(boss.id).lean()).status).toBe('active')
  })

  it('refuses to drop their own admin access', async () => {
    const boss = await account({ admin: true })
    const res = await boss.agent.patch(`/api/admin/users/${boss.id}`).send({ role: 'user' })
    expect(res.status).toBe(409)
    expect((await User.findById(boss.id).lean()).role).toBe('admin')
  })
})

describe('players', () => {
  it('finds a player by name or email, and pages', async () => {
    const boss = await account({ admin: true })
    const target = await account()
    const res = await boss.agent.get(`/api/admin/users?query=${encodeURIComponent(target.email)}`)
    expect(res.status).toBe(200)
    expect(res.body.users.length).toBe(1)
    expect(res.body.users[0].id).toBe(target.id)
    // Nothing secret travels with a player row.
    expect(JSON.stringify(res.body)).not.toContain('passwordHash')
  })

  it('treats a search as text, not as a pattern', async () => {
    const boss = await account({ admin: true })
    const res = await boss.agent.get('/api/admin/users?query=.*')
    expect(res.status).toBe(200)
    expect(res.body.users.length).toBe(0)
  })

  it('shows one player with their play and their ledger', async () => {
    const boss = await account({ admin: true })
    const target = await account({ balance: 5000 })
    await GameRound.create({
      user: target.id,
      gameId: 'slot',
      requestId: 'admin-test-1',
      configVersion: 1,
      stake: 100,
      cost: 100,
      win: 250,
      outcome: {},
      balanceBefore: 5000,
      balanceAfter: 5150,
    })
    const res = await boss.agent.get(`/api/admin/users/${target.id}`)
    expect(res.status).toBe(200)
    expect(res.body.lifetime).toEqual({ rounds: 1, staked: 100, paid: 250, net: 150 })
    expect(res.body.byGame[0].gameId).toBe('slot')
    expect(res.body.transactions[0].type).toBe('signup_bonus')
  })

  it('suspends a player and lets them back in again', async () => {
    const boss = await account({ admin: true })
    const target = await account()
    expect((await boss.agent.patch(`/api/admin/users/${target.id}`).send({ status: 'suspended' })).status).toBe(200)

    // Suspending also revokes the sessions they already hold, so the cookie
    // in their browser stops working there and then.
    expect((await target.agent.get('/api/auth/me')).status).toBe(401)
    // And signing in again says plainly why they cannot.
    const back = await target.agent.post('/api/auth/login').send({ identifier: target.email, password: 'Starlit-Night42' })
    expect(back.status).toBe(403)
    expect(back.body.error.code).toBe('ACCOUNT_SUSPENDED')

    expect((await boss.agent.patch(`/api/admin/users/${target.id}`).send({ status: 'active' })).status).toBe(200)
    const ok = await target.agent.post('/api/auth/login').send({ identifier: target.email, password: 'Starlit-Night42' })
    expect(ok.status).toBe(200)
  })
})

describe('adjusting a balance', () => {
  it('credits coins, writes one ledger row and records who did it', async () => {
    const boss = await account({ admin: true })
    const target = await account({ balance: 1000 })

    const res = await boss.agent.post(`/api/admin/users/${target.id}/adjust`).send({ amount: 500, note: 'Goodwill after an outage' })
    expect(res.status).toBe(200)
    expect(res.body.balance).toBe(1500)

    const tx = await Transaction.findOne({ user: target.id, type: 'admin_adjust' }).lean()
    expect(tx.amount).toBe(500)
    expect(tx.balanceAfter).toBe(1500)
    expect(tx.note).toBe('Goodwill after an outage')

    const entry = await AuditLog.findOne({ action: 'admin.balance_adjusted', target: target.id }).lean()
    expect(String(entry.actor)).toBe(boss.id)
    expect(entry.meta.amount).toBe(500)
    expect(entry.meta.note).toBe('Goodwill after an outage')
  })

  it('debits coins', async () => {
    const boss = await account({ admin: true })
    const target = await account({ balance: 1000 })
    const res = await boss.agent.post(`/api/admin/users/${target.id}/adjust`).send({ amount: -400, note: 'Reversing a duplicate' })
    expect(res.status).toBe(200)
    expect(res.body.balance).toBe(600)
  })

  it('never takes a balance below zero', async () => {
    const boss = await account({ admin: true })
    const target = await account({ balance: 100 })
    const res = await boss.agent.post(`/api/admin/users/${target.id}/adjust`).send({ amount: -500, note: 'Too much' })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('INSUFFICIENT_FUNDS')
    expect((await User.findById(target.id).lean()).balance).toBe(100)
    expect(await Transaction.countDocuments({ user: target.id, type: 'admin_adjust' })).toBe(0)
  })

  it('insists on a reason and a sane amount', async () => {
    const boss = await account({ admin: true })
    const target = await account({ balance: 1000 })
    for (const body of [{ amount: 100 }, { amount: 100, note: 'x' }, { amount: 0, note: 'nothing' }, { amount: 1e9, note: 'far too much' }]) {
      const res = await boss.agent.post(`/api/admin/users/${target.id}/adjust`).send(body)
      expect(res.status).toBe(400)
    }
    expect((await User.findById(target.id).lean()).balance).toBe(1000)
  })
})

describe('games', () => {
  it('lists every game with its rules and version', async () => {
    const boss = await account({ admin: true })
    const res = await boss.agent.get('/api/admin/games')
    expect(res.status).toBe(200)
    const crash = res.body.games.find((g) => g.gameId === 'crash')
    expect(crash.settings.houseEdge).toBeGreaterThan(0)
    expect(crash.version).toBeGreaterThan(0)
  })

  it('saves a rule change, bumps the version and takes effect at once', async () => {
    const boss = await account({ admin: true })
    const before = await GameConfig.findOne({ gameId: 'crash' }).lean()

    const res = await boss.agent.patch('/api/admin/games/crash').send({ settings: { betSeconds: 9 } })
    expect(res.status).toBe(200)
    expect(res.body.game.settings.betSeconds).toBe(9)
    expect(res.body.game.version).toBe(before.version + 1)
    // Untouched rules survive the edit.
    expect(res.body.game.settings.houseEdge).toBe(before.settings.houseEdge)

    invalidateGameCache('crash')
    const live = await getPlayableGame('crash', 'crash')
    expect(live.settings.betSeconds).toBe(9)

    await boss.agent.patch('/api/admin/games/crash').send({ settings: { betSeconds: before.settings.betSeconds } })
  })

  it('refuses rules that would stop the game running, and names the field', async () => {
    const boss = await account({ admin: true })
    const before = await GameConfig.findOne({ gameId: 'crash' }).lean()

    const res = await boss.agent.patch('/api/admin/games/crash').send({ settings: { houseEdge: 0.9, minBet: 999_999 } })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_SETTINGS')
    expect(Object.keys(res.body.error.fields).length).toBeGreaterThan(0)

    const after = await GameConfig.findOne({ gameId: 'crash' }).lean()
    expect(after.settings.houseEdge).toBe(before.settings.houseEdge)
    expect(after.version).toBe(before.version)
  })

  it('takes a game off the floor and puts it back', async () => {
    const boss = await account({ admin: true })
    expect((await boss.agent.patch('/api/admin/games/slot').send({ enabled: false, status: 'maintenance' })).status).toBe(200)
    const off = await GameConfig.findOne({ gameId: 'slot' }).lean()
    expect(off.enabled).toBe(false)
    await boss.agent.patch('/api/admin/games/slot').send({ enabled: true, status: 'available' })
  })
})

describe('rounds and the activity trail', () => {
  it('lists recent rounds with the player who played them', async () => {
    const boss = await account({ admin: true })
    const res = await boss.agent.get('/api/admin/rounds?limit=5')
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body.rounds)).toBe(true)
    if (res.body.rounds[0]) expect(res.body.rounds[0].user).toHaveProperty('username')
  })

  it('records every admin write, newest first', async () => {
    const boss = await account({ admin: true })
    const target = await account({ balance: 100 })
    await boss.agent.post(`/api/admin/users/${target.id}/adjust`).send({ amount: 10, note: 'Trail check' })

    const res = await boss.agent.get('/api/admin/activity?action=admin.balance_adjusted')
    expect(res.status).toBe(200)
    expect(res.body.events[0].action).toBe('admin.balance_adjusted')
    expect(res.body.events[0].actor.username).toBe(`admin_t${n - 1}`)
  })
})
