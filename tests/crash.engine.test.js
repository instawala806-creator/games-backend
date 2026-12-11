import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  ONE,
  buildSeedChain,
  crashPointFrom,
  formatMultiplier,
  multiplierAt,
  payoutFor,
  roundDurationMs,
  timeForMultiplier,
  verifyChainLink,
  verifyRound,
} from '../src/games/crash/engine.js'
import { crashConfigSchema } from '../src/games/crash/config.schema.js'
import { buildDefaultCrashConfig } from '../src/games/crash/defaultConfig.js'

const sha = (v) => createHash('sha256').update(v).digest('hex')
const config = buildDefaultCrashConfig()
const SAMPLE_SEED = 'f1e2d3c4b5a6978877665544332211009988aabbccddeeff00112233445566'

describe('seed chain', () => {
  it('hashes forwards, so each seed proves the one before it', () => {
    const { chain, commitment } = buildSeedChain(500)
    expect(chain).toHaveLength(500)
    expect(commitment).toBe(sha(chain[0]))
    for (let i = 0; i < chain.length - 1; i++) {
      expect(verifyChainLink(chain[i + 1], chain[i])).toBe(true)
    }
  })

  it('rebuilds identically from its terminal seed alone', () => {
    const first = buildSeedChain(200)
    const again = buildSeedChain(200, first.chain[199])
    expect(again.chain).toEqual(first.chain)
    expect(again.commitment).toBe(first.commitment)
  })

  it('refuses a seed that is not the next link', () => {
    const { chain } = buildSeedChain(10)
    expect(verifyChainLink(chain[5], chain[3])).toBe(false)
  })

  it('rejects a nonsense length', () => {
    expect(() => buildSeedChain(0)).toThrow()
  })
})

describe('crash point', () => {
  it('is the same every time for the same seed and salt', () => {
    const seed = 'a'.repeat(64)
    expect(crashPointFrom(seed, 'salt', 0.03)).toBe(crashPointFrom(seed, 'salt', 0.03))
  })

  it('changes when the salt changes', () => {
    const seed = 'b'.repeat(64)
    expect(crashPointFrom(seed, 'one', 0.03)).not.toBe(crashPointFrom(seed, 'two', 0.03))
  })

  it('never falls below 1.00×', () => {
    const { chain } = buildSeedChain(3000, SAMPLE_SEED)
    for (const seed of chain) expect(crashPointFrom(seed, config.salt, config.houseEdge)).toBeGreaterThanOrEqual(ONE)
  })

  it('pays the same 97% whatever multiplier you aim for', () => {
    // P(crash >= x) should be (1 - houseEdge) / x, so RTP is flat across targets.
    // Fixed terminal seed: the same 60,000 rounds every run, so this never flakes.
    const { chain } = buildSeedChain(60_000, SAMPLE_SEED)
    const points = chain.map((s) => crashPointFrom(s, config.salt, config.houseEdge))
    for (const target of [ONE + 1, 150, 200, 500, 1000]) {
      const survived = points.filter((p) => p >= target).length / points.length
      const rtp = (survived * target) / ONE
      expect(rtp).toBeGreaterThan(0.93)
      expect(rtp).toBeLessThan(1.01)
    }
  })

  it('busts instantly about as often as the house edge says', () => {
    const { chain } = buildSeedChain(40_000, SAMPLE_SEED)
    const instant = chain.filter((s) => crashPointFrom(s, config.salt, config.houseEdge) === ONE).length / chain.length
    expect(instant).toBeGreaterThan(0.02)
    expect(instant).toBeLessThan(0.042)
  })

  it('refuses an impossible house edge', () => {
    expect(() => crashPointFrom('seed', 'salt', 1)).toThrow()
    expect(() => crashPointFrom('seed', 'salt', -0.1)).toThrow()
  })
})

describe('the climb', () => {
  const r = config.growthRate

  it('starts at 1.00× and only ever rises', () => {
    expect(multiplierAt(0, r)).toBe(ONE)
    expect(multiplierAt(-50, r)).toBe(ONE)
    let last = ONE
    for (let ms = 0; ms <= 20_000; ms += 97) {
      const m = multiplierAt(ms, r)
      expect(m).toBeGreaterThanOrEqual(last)
      last = m
    }
  })

  it('reaches 2.00× at six seconds, as the default rate promises', () => {
    expect(multiplierAt(6000, r)).toBe(200)
    expect(multiplierAt(5900, r)).toBeLessThan(200)
  })

  it('agrees with its own inverse', () => {
    for (const target of [150, 200, 337, 1000, 5000]) {
      const t = timeForMultiplier(target, r)
      expect(multiplierAt(t, r)).toBeGreaterThanOrEqual(target)
      expect(multiplierAt(t - 2, r)).toBeLessThan(target)
    }
    expect(timeForMultiplier(ONE, r)).toBe(0)
    expect(roundDurationMs(200, r)).toBe(timeForMultiplier(200, r))
  })
})

describe('payouts', () => {
  it('pays stake times multiplier, rounded down', () => {
    expect(payoutFor(100, 247, 1e9)).toBe(247)
    expect(payoutFor(33, 333, 1e9)).toBe(109) // 109.89 -> 109
    expect(payoutFor(100, ONE, 1e9)).toBe(100)
  })

  it('never pays more profit than the house allows', () => {
    expect(payoutFor(1000, 100_000, 5000)).toBe(6000)
  })

  it('formats as two decimals', () => {
    expect(formatMultiplier(247)).toBe('2.47')
    expect(formatMultiplier(ONE)).toBe('1.00')
  })
})

describe('verification', () => {
  it('re-derives a round from the seed a player was shown', () => {
    const { chain } = buildSeedChain(50)
    const crashPoint = crashPointFrom(chain[7], config.salt, config.houseEdge)
    const check = verifyRound({
      seed: chain[7],
      previousSeed: chain[6],
      salt: config.salt,
      houseEdge: config.houseEdge,
      crashPoint,
    })
    expect(check.crashMatches).toBe(true)
    expect(check.chainMatches).toBe(true)
    expect(check.hash).toBe(chain[6])
  })

  it('catches a doctored crash point', () => {
    const { chain } = buildSeedChain(5)
    const check = verifyRound({ seed: chain[2], previousSeed: chain[1], salt: config.salt, houseEdge: config.houseEdge, crashPoint: 99_999 })
    expect(check.crashMatches).toBe(false)
  })
})

describe('config', () => {
  it('ships a valid default', () => {
    expect(crashConfigSchema.safeParse(config).success).toBe(true)
  })

  it('rejects chips outside the table limits', () => {
    expect(crashConfigSchema.safeParse({ ...config, chips: [1, 50] }).success).toBe(false)
  })

  it('rejects unsorted chips and a backwards bet range', () => {
    expect(crashConfigSchema.safeParse({ ...config, chips: [100, 50] }).success).toBe(false)
    expect(crashConfigSchema.safeParse({ ...config, minBet: 60_000 }).success).toBe(false)
  })

  it('rejects an auto cash-out above the top multiplier', () => {
    expect(crashConfigSchema.safeParse({ ...config, autoCashOut: { min: 101, max: 2_000_000 } }).success).toBe(false)
  })
})
