import { describe, expect, it } from 'vitest'
import { evaluateLine, spin } from '../src/games/slot/engine.js'
import { buildDefaultSlotConfig, buildStrip } from '../src/games/slot/defaultConfig.js'
import { slotConfigSchema } from '../src/games/slot/config.schema.js'

const config = slotConfigSchema.parse(buildDefaultSlotConfig())
const { paytable, wild } = config

// A config whose reels are fixed columns, so a test controls the grid exactly.
function fixedGrid(rows) {
  const c = structuredClone(config)
  c.reels = [0, 1, 2, 3, 4].map((reel) => {
    const col = rows.map((r) => r[reel])
    return [...col, ...Array(10 - col.length).fill('lemon')]
  })
  return c
}
const zero = () => 0

describe('evaluateLine', () => {
  it('pays 3, 4 and 5 of a kind from the left', () => {
    expect(evaluateLine(['bell', 'bell', 'bell', 'grape', 'bell'], paytable, wild, 'diamond')).toMatchObject({ symbol: 'bell', count: 3 })
    expect(evaluateLine(['seven', 'seven', 'seven', 'seven', 'seven'], paytable, wild, 'diamond')).toMatchObject({ symbol: 'seven', count: 5, multiplier: 500 })
  })
  it('does not pay two of a kind or wins that skip the first reel', () => {
    expect(evaluateLine(['bell', 'bell', 'grape', 'bell', 'bell'], paytable, wild, 'diamond')).toBeNull()
    expect(evaluateLine(['grape', 'bell', 'bell', 'bell', 'bell'], paytable, wild, 'diamond')).toBeNull()
  })
  it('lets wilds substitute', () => {
    expect(evaluateLine(['seven', 'wild', 'seven', 'wild', 'cherry'], paytable, wild, 'diamond')).toMatchObject({ symbol: 'seven', count: 4 })
  })
  it('takes the better of a wild run and the substituted symbol', () => {
    // 3 wilds (50x) beats 4 cherries (20x).
    expect(evaluateLine(['wild', 'wild', 'wild', 'cherry', 'lemon'], paytable, wild, 'diamond')).toMatchObject({ symbol: 'wild', count: 3, multiplier: 50 })
    // 5 sevens (500x) beats 2 wilds (no pay).
    expect(evaluateLine(['wild', 'wild', 'seven', 'seven', 'seven'], paytable, wild, 'diamond')).toMatchObject({ symbol: 'seven', count: 5 })
  })
  it('never lets a wild substitute for the scatter', () => {
    expect(evaluateLine(['diamond', 'wild', 'wild', 'lemon', 'lemon'], paytable, wild, 'diamond')).toBeNull()
  })
})

describe('spin', () => {
  it('returns a rows x reels grid and pays the middle line', () => {
    const c = fixedGrid([
      ['lemon', 'grape', 'cherry', 'grape', 'lemon'],
      ['seven', 'seven', 'seven', 'bell', 'grape'],
      ['grape', 'lemon', 'grape', 'cherry', 'cherry'],
    ])
    const r = spin(c, zero, { totalBet: 100 })
    expect(r.grid).toHaveLength(3)
    expect(r.grid[0]).toHaveLength(5)
    const mid = r.lineWins.find((w) => w.line === 0)
    expect(mid).toMatchObject({ symbol: 'seven', count: 3, payout: 30 * 10 })
    expect(mid.positions).toEqual([[1, 0], [1, 1], [1, 2]])
  })

  it('pays scatters anywhere, awards free spins, and applies the free-spin multiplier', () => {
    const c = fixedGrid([
      ['diamond', 'grape', 'cherry', 'grape', 'lemon'],
      ['bell', 'diamond', 'grape', 'bell', 'grape'],
      ['grape', 'lemon', 'lemon', 'diamond', 'cherry'],
    ])
    const base = spin(c, zero, { totalBet: 100 })
    expect(base.scatter).toMatchObject({ count: 3, payout: 200 }) // 3 diamonds = 2x total bet
    expect(base.freeSpinsAwarded).toBe(10)
    const free = spin(c, zero, { totalBet: 100, freeSpin: true })
    expect(free.scatter.payout).toBe(200 * config.freeSpins.winMultiplier)
  })

  it('only ever pays whole coins', () => {
    let seed = 7
    const rnd = (max) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % max)
    for (let i = 0; i < 5000; i++) {
      const r = spin(config, rnd, { totalBet: config.bets[i % config.bets.length] })
      expect(Number.isInteger(r.totalWin)).toBe(true)
    }
  })
})

describe('config', () => {
  it('builds strips with exactly the requested symbol counts', () => {
    const strip = buildStrip({ cherry: 3, bell: 2, wild: 1 })
    expect(strip).toHaveLength(6)
    expect(strip.filter((s) => s === 'cherry')).toHaveLength(3)
  })
  it('rejects bets that do not divide by the number of lines', () => {
    const bad = { ...buildDefaultSlotConfig(), bets: [15] }
    expect(slotConfigSchema.safeParse(bad).success).toBe(false)
  })
  it('rejects unknown symbols on a reel', () => {
    const bad = buildDefaultSlotConfig()
    bad.reels[2][0] = 'banana'
    expect(slotConfigSchema.safeParse(bad).success).toBe(false)
  })
})
