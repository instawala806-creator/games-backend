import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import request from 'supertest'
import mongoose from 'mongoose'
import { randomUUID } from 'node:crypto'
import { io as connect } from 'socket.io-client'
import { connectDb, disconnectDb } from '../src/config/db.js'
import { createApp } from '../src/app.js'
import { ensureDefaultGames, invalidateGameCache } from '../src/services/gameConfig.service.js'
import { closeRealtime, initRealtime, maskName, publishWin } from '../src/realtime/index.js'

const app = createApp()
let server
let url
const sockets = []

function open(cookie) {
  const s = connect(url, { path: '/socket.io', transports: ['websocket'], extraHeaders: cookie ? { cookie } : {}, forceNew: true })
  sockets.push(s)
  return s
}
const next = (socket, event) => new Promise((resolve) => socket.once(event, resolve))

beforeAll(async () => {
  if (!process.env.MONGODB_DB?.endsWith('_test')) throw new Error('Refusing to run: MONGODB_DB must end in _test')
  await connectDb()
  await ensureDefaultGames()
  invalidateGameCache()
  server = http.createServer(app)
  initRealtime(server)
  await new Promise((r) => server.listen(0, r))
  url = `http://127.0.0.1:${server.address().port}`
})
afterAll(async () => {
  sockets.forEach((s) => s.close())
  await closeRealtime()
  await new Promise((r) => server.close(r))
  await mongoose.connection.dropDatabase()
  await disconnectDb()
})

describe('realtime', () => {
  it('lets guests connect for the public feed and online count', async () => {
    const guest = open()
    const [online, recent] = await Promise.all([next(guest, 'online'), next(guest, 'wins:recent')])
    expect(online).toBeGreaterThanOrEqual(1)
    expect(Array.isArray(recent)).toBe(true)
  })

  it("pushes a player's new balance to all of their open sessions after a spin", async () => {
    const agent = request.agent(app)
    const reg = await agent
      .post('/api/auth/register')
      .send({ username: 'rt_player', email: 'rt@example.test', password: 'Starlit-Night42', acceptTerms: true })
    const cookie = reg.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ')
    const tabA = open(cookie)
    const tabB = open(cookie)
    const stranger = open()
    await Promise.all([next(tabA, 'online'), next(tabB, 'online'), next(stranger, 'online')])

    let strangerGotBalance = false
    stranger.on('balance', () => (strangerGotBalance = true))
    const gotA = next(tabA, 'balance')
    const gotB = next(tabB, 'balance')
    const spin = await agent.post('/api/games/slot/spin').send({ bet: 100, requestId: randomUUID() })
    const [a, b] = await Promise.all([gotA, gotB])
    expect(a.balance).toBe(spin.body.balance)
    expect(b.balance).toBe(spin.body.balance)
    await new Promise((r) => setTimeout(r, 100))
    expect(strangerGotBalance).toBe(false)
  })

  it('broadcasts big wins with a masked name', async () => {
    const watcher = open()
    await next(watcher, 'online')
    const got = next(watcher, 'win')
    publishWin({ username: 'jackpot_jo', gameId: 'slot', gameName: 'Starlit Sevens', win: 1500, stake: 100 })
    const item = await got
    expect(item).toMatchObject({ player: 'ja***o', win: 1500, multiplier: 15, gameName: 'Starlit Sevens' })
    expect(JSON.stringify(item)).not.toContain('jackpot_jo')
    expect(maskName('ab')).toBe('a***')
  })
})
