import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDb, disconnectDb } from '../src/config/db.js'
import { loadChain } from '../src/services/crash.service.js'
import { CrashChain } from '../src/models/CrashChain.js'
import { buildSeedChain, crashPointFrom, sha256, verifyChainLink } from '../src/games/crash/engine.js'

// A chain is finite, and in production it runs out in a few days of play. The
// table has to carry on when it does, without ever repeating a round number
// and without losing the means to check a round from the chain it retired.

const SETTINGS = { salt: 'brass-ascent-test-salt', houseEdge: 0.03, chainLength: 4 }
const stored = () => CrashChain.findOne({ gameId: 'crash' }).select('+terminalSeed +retired').lean()

beforeAll(async () => {
  if (!process.env.MONGODB_DB?.endsWith('_test')) throw new Error('Refusing to run: MONGODB_DB must end in _test')
  await connectDb()
})
afterAll(async () => {
  await CrashChain.deleteMany({})
  await mongoose.connection.dropDatabase()
  await disconnectDb()
})
beforeEach(async () => {
  await CrashChain.deleteMany({})
})

describe('the seed chain', () => {
  it('commits once and hands its seeds out in order, oldest first', async () => {
    const chain = await loadChain(SETTINGS)
    const doc = await stored()
    expect(doc.commitment).toBe(chain.commitment)
    expect(doc.generation).toBe(1)
    expect(doc.startRoundNo).toBe(0)

    const { chain: expected } = buildSeedChain(doc.length, doc.terminalSeed)
    for (let i = 0; i < 4; i++) {
      const round = await chain.next()
      expect(round).toMatchObject({ roundNo: i, seed: expected[i], commitment: doc.commitment })
      expect(round.hash).toBe(sha256(round.seed))
    }
  })

  it('carries on with a freshly committed chain once the old one is spent', async () => {
    const chain = await loadChain(SETTINGS)
    const first = chain.commitment

    const rounds = []
    for (let i = 0; i < 9; i++) rounds.push(await chain.next())

    // Nine rounds over three chains: numbering runs straight through.
    expect(rounds.map((r) => r.roundNo)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(new Set(rounds.map((r) => r.seed)).size).toBe(9)
    expect(chain.generation).toBe(3)
    expect(chain.commitment).not.toBe(first)

    // Inside a chain every seed hashes into the one before it; across the
    // join it does not, which is exactly what the new commitment is for.
    for (let i = 1; i < rounds.length; i++) {
      const sameChain = rounds[i].commitment === rounds[i - 1].commitment
      expect(verifyChainLink(rounds[i].seed, rounds[i - 1].seed)).toBe(sameChain)
    }
    expect(new Set(rounds.map((r) => r.commitment)).size).toBe(3)
  })

  it('keeps every retired chain whole, so its rounds can still be checked', async () => {
    const chain = await loadChain(SETTINGS)
    const first = chain.commitment
    const rounds = []
    for (let i = 0; i < 5; i++) rounds.push(await chain.next())

    const doc = await stored()
    expect(doc.retired.map((r) => r.generation)).toEqual([1])
    const old = doc.retired[0]
    expect(old).toMatchObject({ commitment: first, length: 4, startRoundNo: 0, salt: SETTINGS.salt })

    // Rebuilt from what was kept, the retired chain still matches what was
    // published before its first round, and still gives the same results.
    const { chain: rebuilt, commitment } = buildSeedChain(old.length, old.terminalSeed)
    expect(commitment).toBe(first)
    expect(rounds.slice(0, 4).map((r) => r.seed)).toEqual(rebuilt)
    expect(crashPointFrom(rounds[0].seed, old.salt, old.houseEdge)).toBeGreaterThanOrEqual(100)
  })

  it('picks a live chain up where a restart left it, never replaying a round', async () => {
    const first = await loadChain(SETTINGS)
    const seen = [await first.next(), await first.next()]

    const resumed = await loadChain(SETTINGS) // a fresh boot, same database
    expect(resumed.commitment).toBe(first.commitment)
    const after = await resumed.next()
    expect(after.roundNo).toBe(2)
    expect(seen.map((r) => r.seed)).not.toContain(after.seed)
  })

  it('numbers a chain committed before rollover existed, instead of retiring it', async () => {
    const { chain: seeds, commitment } = buildSeedChain(4)
    await CrashChain.collection.insertOne({
      gameId: 'crash',
      terminalSeed: seeds[3],
      length: 4,
      commitment,
      salt: SETTINGS.salt,
      houseEdge: SETTINGS.houseEdge,
      cursor: 1,
      exhaustedAt: null,
    })

    const chain = await loadChain(SETTINGS)
    expect(chain.commitment).toBe(commitment) // the committed chain is kept
    const round = await chain.next()
    expect(round).toMatchObject({ roundNo: 1, seed: seeds[1], commitment })
    const doc = await stored()
    expect(doc).toMatchObject({ generation: 1, startRoundNo: 0 })
    expect(doc.retired ?? []).toEqual([])
  })
})
