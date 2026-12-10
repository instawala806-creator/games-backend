import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import request from 'supertest'
import mongoose from 'mongoose'
import { io as connect } from 'socket.io-client'
import { connectDb, disconnectDb } from '../src/config/db.js'
import { createApp } from '../src/app.js'
import { ensureDefaultGames, invalidateGameCache } from '../src/services/gameConfig.service.js'
import { closeRealtime, initRealtime } from '../src/realtime/index.js'
import { bank, refundInterruptedRounds, startLiveTables, __test } from '../src/services/blackjackLive.service.js'
import { RANKS, SUITS } from '../src/games/blackjack/engine.js'
import { User } from '../src/models/User.js'
import { Transaction } from '../src/models/Transaction.js'
import { GameRound } from '../src/models/GameRound.js'
import { BlackjackTableRound } from '../src/models/BlackjackTableRound.js'

// Live tables run with time sped up: one "second" is 40 ms, dealing is instant.
const app = createApp()
let server
let url
let stopTables
let n = 0
const sockets = []
const c = (name) => RANKS.indexOf(name.slice(0, -1)) + 13 * SUITS.indexOf(name.slice(-1))
const rig = (...cards) => () => [...cards.map(c), ...Array(40).fill(c('2C'))]

async function player() {
  n++
  const agent = request.agent(app)
  const reg = await agent.post('/api/auth/register').send({ username: `live_${n}`, email: `live${n}@example.test`, password: 'Starlit-Night42', acceptTerms: true })
  expect(reg.status).toBe(201)
  const cookie = reg.headers['set-cookie'].map((x) => x.split(';')[0]).join('; ')
  const socket = connect(url, { path: '/socket.io', transports: ['websocket'], extraHeaders: { cookie }, forceNew: true })
  sockets.push(socket)
  await new Promise((r) => socket.once('connect', r))
  return { socket, id: reg.body.user.id, agent }
}
const send = (p, event, data) => p.socket.timeout(5000).emitWithAck(event, data)
/** Resolves with the first table state that matches. */
const until = (p, pred) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('state never matched')), 8000)
    const on = (s) => {
      if (pred(s)) {
        clearTimeout(t)
        p.socket.off('bj:state', on)
        resolve(s)
      }
    }
    p.socket.on('bj:state', on)
  })
const balanceOf = async (id) => (await User.findById(id).lean()).balance
const ledgerOf = async (id) => (await Transaction.find({ user: id })).reduce((t, x) => t + x.amount, 0)

beforeAll(async () => {
  if (!process.env.MONGODB_DB?.endsWith('_test')) throw new Error('Refusing to run: MONGODB_DB must end in _test')
  await connectDb()
  await mongoose.connection.dropDatabase()
  await connectDb()
  await ensureDefaultGames()
  invalidateGameCache()
  server = http.createServer(app)
  const io = initRealtime(server)
  stopTables = await startLiveTables(io, { timing: { second: 40, deal: 0, dealer: 0, reveal: 0 } })
  await new Promise((r) => server.listen(0, r))
  url = `http://127.0.0.1:${server.address().port}`
})
afterAll(async () => {
  sockets.forEach((s) => s.close())
  stopTables?.()
  await closeRealtime()
  await new Promise((r) => server.close(r))
  await mongoose.connection.dropDatabase()
  await disconnectDb()
})
beforeEach(() => {
  for (const t of __test.tables.values()) t.deps.makeShoe = undefined
})

describe('live blackjack tables', () => {
  it('lists the tables with four seats each', async () => {
    const res = await request(app).get('/api/games/blackjack/tables')
    expect(res.status).toBe(200)
    expect(res.body.tables).toHaveLength(3)
    expect(res.body.tables[0]).toMatchObject({ id: 't1', seats: 4, taken: 0 })
  })

  it('seats two players, deals to both, plays the turns in seat order and pays out', async () => {
    const a = await player()
    const b = await player()
    const table = __test.tables.get('t1')
    // Deal order: seat 0, seat 1, dealer up, seat 0, seat 1, dealer hole, then draws.
    table.deps.makeShoe = rig('10S', '10H', '6D', '7C', '8C', '10D', 'KS')
    for (const p of [a, b]) expect((await send(p, 'bj:watch', { tableId: 't1' })).ok).toBe(true)
    expect((await send(a, 'bj:sit', { tableId: 't1', seat: 0 })).ok).toBe(true)
    expect((await send(b, 'bj:sit', { tableId: 't1', seat: 0 })).error.code).toBe('SEAT_TAKEN')
    expect((await send(b, 'bj:sit', { tableId: 't1', seat: 1 })).ok).toBe(true)

    const myTurn = until(a, (s) => s.phase === 'playing' && s.turn === 0)
    expect((await send(a, 'bj:bet', { main: 100, pairs: 10 })).ok).toBe(true)
    expect((await send(b, 'bj:bet', { main: 200 })).ok).toBe(true)
    const s = await myTurn
    expect(s.dealer.cards).toEqual(['6D', null]) // hole card hidden
    expect(s.seats[0].play.hands[0].cards).toEqual(['10S', '7C'])
    expect(s.seats[1].play.hands[0].cards).toEqual(['10H', '8C'])
    expect(s.seats[0].play.actions).toContain('stand')
    expect(s.seats[1].play.actions).toEqual([])

    expect((await send(b, 'bj:act', { action: 'stand' })).error.code).toBe('NOT_YOUR_TURN')
    const bTurn = until(b, (x) => x.turn === 1)
    expect((await send(a, 'bj:act', { action: 'stand' })).ok).toBe(true)
    await bTurn
    const done = until(a, (x) => x.phase === 'settled')
    expect((await send(b, 'bj:act', { action: 'stand' })).ok).toBe(true)
    const end = await done
    expect(end.dealer.cards).toEqual(['6D', '10D', 'KS']) // 16, draws, busts
    expect(end.seats[0].play.hands[0]).toMatchObject({ outcome: 'win', payout: 200 })
    expect(end.seats[1].play.hands[0]).toMatchObject({ outcome: 'win', payout: 400 })

    expect(await balanceOf(a.id)).toBe(10000 - 110 + 200)
    expect(await balanceOf(b.id)).toBe(10000 - 200 + 400)
    for (const p of [a, b]) expect(await ledgerOf(p.id)).toBe(await balanceOf(p.id))
    expect(await GameRound.countDocuments({ user: a.id, gameId: 'blackjack' })).toBe(1)
    expect((await BlackjackTableRound.findOne({ tableId: 't1' }).sort({ createdAt: -1 }).lean()).status).toBe('settled')

    await until(a, (x) => x.phase === 'betting') // next round opens by itself
    for (const p of [a, b]) await send(p, 'bj:leave')
  })

  it('stands for a player whose time runs out, and frees seats of players who leave', async () => {
    const a = await player()
    const table = __test.tables.get('t2')
    table.deps.makeShoe = rig('10S', '9D', '5C', '10C', '10D')
    await send(a, 'bj:watch', { tableId: 't2' })
    await send(a, 'bj:sit', { tableId: 't2', seat: 2 })
    expect((await send(a, 'bj:sit', { tableId: 't3', seat: 0 })).error.code).toBe('SEATED_ELSEWHERE')
    const settled = until(a, (s) => s.phase === 'settled')
    await send(a, 'bj:bet', { main: 50 })
    const end = await settled // never acted: stood on 15 after the turn timer
    expect(end.seats[2].play.hands[0].cards).toHaveLength(2)
    expect(end.seats[2].play.hands[0].outcome).toBe('lose')
    expect(await ledgerOf(a.id)).toBe(await balanceOf(a.id))
    await send(a, 'bj:leave')
    expect(table.view().seats[2].player).toBeNull()
  })

  it('refuses guests, bad stakes and bets after betting has closed', async () => {
    const guest = connect(url, { path: '/socket.io', transports: ['websocket'], forceNew: true })
    sockets.push(guest)
    await new Promise((r) => guest.once('connect', r))
    expect((await guest.timeout(5000).emitWithAck('bj:watch', { tableId: 't3' })).ok).toBe(true)
    expect((await guest.timeout(5000).emitWithAck('bj:sit', { tableId: 't3', seat: 0 })).error.code).toBe('UNAUTHORIZED')

    const a = await player()
    await send(a, 'bj:watch', { tableId: 't3' })
    await send(a, 'bj:sit', { tableId: 't3', seat: 3 })
    expect((await send(a, 'bj:bet', { main: 15 })).error.code).toBe('INVALID_BET')
    expect((await send(a, 'bj:bet', { main: 100, threes: 9000 })).error.code).toBe('INVALID_SIDE_BET')
    __test.tables.get('t3').deps.makeShoe = rig('10S', '9D', '7C', '10C', '10D')
    const playing = until(a, (s) => s.phase === 'playing')
    await send(a, 'bj:bet', { main: 100 })
    await playing
    expect((await send(a, 'bj:bet', { main: 100 })).error.code).toBe('BETS_CLOSED')
    await send(a, 'bj:act', { action: 'stand' })
    await send(a, 'bj:leave')
  })

  it('keeps a seat through a quick reconnect and frees it after the grace period', async () => {
    const a = await player()
    const table = __test.tables.get('t3')
    await send(a, 'bj:watch', { tableId: 't3' })
    await send(a, 'bj:sit', { tableId: 't3', seat: 1 })
    a.socket.disconnect()
    await new Promise((r) => setTimeout(r, 150))
    expect(table.view().seats[1].player).toMatchObject({ id: a.id, away: true })
    a.socket.connect()
    await new Promise((r) => a.socket.once('connect', r))
    await send(a, 'bj:watch', { tableId: 't3' })
    expect(table.view().seats[1].player.away).toBe(false)
    a.socket.disconnect()
    await new Promise((r) => setTimeout(r, 20 * 40 + 300)) // reconnectSeconds at test speed
    expect(table.view().seats[1].player).toBeNull()
  })

  it('cancels a round and refunds unpaid stakes when the database fails mid-round', async () => {
    const a = await player()
    const table = __test.tables.get('t2')
    table.deps.makeShoe = rig('10S', '9D', '7C', '10C', '10D')
    await send(a, 'bj:watch', { tableId: 't2' })
    await send(a, 'bj:sit', { tableId: 't2', seat: 0 })
    const realSettle = bank.settle
    bank.settle = async () => {
      throw new Error('database unavailable')
    }
    try {
      const playing = until(a, (s) => s.phase === 'playing')
      await send(a, 'bj:bet', { main: 200 })
      await playing
      expect(await balanceOf(a.id)).toBe(9800)
      const reopened = until(a, (s) => s.phase === 'betting')
      expect((await send(a, 'bj:act', { action: 'stand' })).error.code).toBe('INTERNAL')
      const s = await reopened // the table carries on
      expect(s.seats[0].player.id).toBe(a.id)
    } finally {
      bank.settle = realSettle
    }
    expect(await balanceOf(a.id)).toBe(10000)
    expect(await ledgerOf(a.id)).toBe(10000)
    expect(await Transaction.countDocuments({ user: a.id, type: 'refund' })).toBe(1)
    await send(a, 'bj:leave')
  })

  it('refunds every stake of a round cut short by a restart', async () => {
    const a = await player()
    const roundId = await bank.openRound('t1', 1)
    expect(await bank.debit(a.id, 300, { roundId, seat: 0 })).toBe(true)
    expect(await bank.debit(a.id, 100, { roundId, seat: 0 })).toBe(true) // a double
    expect(await balanceOf(a.id)).toBe(9600)
    expect(await refundInterruptedRounds()).toBeGreaterThanOrEqual(1)
    expect(await balanceOf(a.id)).toBe(10000)
    expect(await ledgerOf(a.id)).toBe(10000)
    expect((await BlackjackTableRound.findById(roundId).lean()).status).toBe('void')
    expect(await Transaction.countDocuments({ user: a.id, type: 'refund' })).toBe(1)
  })
})
