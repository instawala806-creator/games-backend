import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connectDb, disconnectDb } from '../src/config/db.js'
import { ensureDefaultGames, getPlayableGame, invalidateGameCache } from '../src/services/gameConfig.service.js'
import { GameConfig } from '../src/models/GameConfig.js'

// A release that adds a rule must not strand a table set up before it
// existed. These tests stand in for exactly that: an older stored config,
// then a boot of the current code over the top of it.

beforeAll(async () => {
  await connectDb()
  await ensureDefaultGames()
})

afterAll(async () => {
  await GameConfig.deleteMany({})
  await disconnectDb()
})

describe('settings written by an older release', () => {
  it('fills in a rule the stored config has never heard of', async () => {
    // Take the two newest crash rules back out, as an older install would have.
    const before = await GameConfig.findOne({ gameId: 'crash' }).lean()
    await GameConfig.updateOne(
      { gameId: 'crash' },
      { $unset: { 'settings.maxRoundStake': '', 'settings.maxUserRoundStake': '' } },
    )
    invalidateGameCache('crash')

    // Without the backfill the game refuses to start at all.
    await expect(getPlayableGame('crash', 'crash')).rejects.toThrow()

    await ensureDefaultGames()
    invalidateGameCache('crash')

    const { settings, game } = await getPlayableGame('crash', 'crash')
    expect(settings.maxRoundStake).toBeGreaterThan(0)
    expect(settings.maxUserRoundStake).toBeGreaterThan(0)
    // The rules a round is stamped with changed, so the version moves on.
    expect(game.version).toBe(before.version + 1)
  })

  it('leaves a value an operator has already chosen alone', async () => {
    await GameConfig.updateOne({ gameId: 'crash' }, { $set: { 'settings.maxBet': 1234, 'settings.chips': [10, 100] } })
    await GameConfig.updateOne({ gameId: 'crash' }, { $unset: { 'settings.maxRoundStake': '' } })
    await ensureDefaultGames()
    invalidateGameCache('crash')

    const doc = await GameConfig.findOne({ gameId: 'crash' }).lean()
    expect(doc.settings.maxBet).toBe(1234)
    expect(doc.settings.chips).toEqual([10, 100])
    expect(doc.settings.maxRoundStake).toBeGreaterThan(0)
  })

  it('fills a gap inside a nested rule without replacing the whole of it', async () => {
    await GameConfig.updateOne({ gameId: 'crash' }, { $set: { 'settings.autoCashOut': { min: 150 } } })
    await ensureDefaultGames()

    const doc = await GameConfig.findOne({ gameId: 'crash' }).lean()
    expect(doc.settings.autoCashOut.min).toBe(150) // the operator's choice
    expect(doc.settings.autoCashOut.max).toBeGreaterThan(150) // the missing half
  })

  it('changes nothing, and bumps no version, when the config is current', async () => {
    await ensureDefaultGames()
    const first = await GameConfig.find({}, { gameId: 1, version: 1, settings: 1 }).sort({ gameId: 1 }).lean()
    await ensureDefaultGames()
    const second = await GameConfig.find({}, { gameId: 1, version: 1, settings: 1 }).sort({ gameId: 1 }).lean()
    expect(second).toEqual(first)
  })
})
