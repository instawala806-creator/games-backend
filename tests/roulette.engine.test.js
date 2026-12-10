import { describe, expect, it } from 'vitest'
import { BETS, colorOf, insideKey, WHEEL_ORDER } from '../src/games/roulette/rules.js'
import { normaliseBets, settle } from '../src/games/roulette/engine.js'
import { buildDefaultRouletteConfig } from '../src/games/roulette/defaultConfig.js'
import { rouletteConfigSchema } from '../src/games/roulette/config.schema.js'

const cfg = buildDefaultRouletteConfig()

describe('roulette table', () => {
  it('has a proper European wheel', () => {
    expect(WHEEL_ORDER).toHaveLength(37)
    expect(new Set(WHEEL_ORDER).size).toBe(37)
    expect(colorOf(0)).toBe('green')
    expect(colorOf(32)).toBe('red')
    expect(colorOf(15)).toBe('black')
    // Colours alternate around the wheel after the zero.
    for (let i = 1; i < 36; i++) expect(colorOf(WHEEL_ORDER[i])).not.toBe(colorOf(WHEEL_ORDER[i + 1]))
  })

  it('offers every standard bet, and only those', () => {
    const count = (t) => [...BETS.values()].filter((b) => b.type === t).length
    expect(count('straight')).toBe(37)
    expect(count('split')).toBe(60)
    expect(count('street')).toBe(12)
    expect(count('corner')).toBe(22)
    expect(count('line')).toBe(11)
    expect(BETS.has(insideKey('split', [3, 4]))).toBe(false) // not adjacent on the layout
    expect(BETS.has(insideKey('corner', [3, 4, 6, 7]))).toBe(false)
  })

  it('every bet returns 36/37 of the stake on average (97.30% RTP)', () => {
    for (const b of BETS.values()) expect((b.numbers.length * (b.payout + 1)) / 37).toBeCloseTo(36 / 37, 12)
  })

  it('config validates', () => {
    expect(rouletteConfigSchema.safeParse(cfg).success).toBe(true)
    expect(rouletteConfigSchema.safeParse({ ...cfg, chips: [50, 10] }).success).toBe(false)
  })
})

describe('roulette settlement', () => {
  it('pays each bet type correctly', () => {
    const bets = [
      { key: 'straight:17', amount: 10 },
      { key: 'split:17-20', amount: 10 },
      { key: 'street:16-17-18', amount: 10 },
      { key: 'corner:13-14-16-17', amount: 10 },
      { key: 'line:13-14-15-16-17-18', amount: 10 },
      { key: 'dozen:2', amount: 10 },
      { key: 'column:2', amount: 10 },
      { key: 'black', amount: 10 },
      { key: 'odd', amount: 10 },
      { key: 'low', amount: 10 },
      { key: 'red', amount: 10 },
    ]
    const r = settle(bets, 17)
    const win = Object.fromEntries(r.bets.map((b) => [b.key, b.win]))
    expect(win).toEqual({
      'straight:17': 360,
      'split:17-20': 180,
      'street:16-17-18': 120,
      'corner:13-14-16-17': 90,
      'line:13-14-15-16-17-18': 60,
      'dozen:2': 30,
      'column:2': 30,
      black: 20,
      odd: 20,
      low: 20,
      red: 0,
    })
    expect(r.color).toBe('black')
    expect(r.totalWin).toBe(930)
  })

  it('zero loses every outside bet but pays its own bets', () => {
    const r = settle(
      [
        { key: 'red', amount: 100 },
        { key: 'even', amount: 100 },
        { key: 'straight:0', amount: 10 },
        { key: 'basket:0-1-2-3', amount: 10 },
        { key: 'trio:0-1-2', amount: 10 },
      ],
      0,
    )
    expect(r.totalWin).toBe(360 + 90 + 120)
  })

  it('merges duplicate spots and enforces limits', () => {
    const ok = normaliseBets([{ key: 'red', amount: 50 }, { key: 'red', amount: 50 }, { key: 'straight:7', amount: 10 }], cfg)
    expect(ok.total).toBe(110)
    expect(ok.bets).toHaveLength(2)
    expect(normaliseBets([{ key: 'straight:37', amount: 10 }], cfg).error.code).toBe('INVALID_BET')
    expect(normaliseBets([{ key: 'straight:7', amount: 5 }], cfg).error.code).toBe('BET_TOO_SMALL')
    expect(normaliseBets([{ key: 'straight:7', amount: 600 }, { key: 'straight:7', amount: 600 }], cfg).error.code).toBe('BET_LIMIT')
    expect(normaliseBets([], cfg).error.code).toBe('NO_BETS')
    const many = Array.from({ length: 37 }, (_, i) => ({ key: `straight:${i}`, amount: 1000 }))
    many.push({ key: 'red', amount: 20_000 })
    expect(normaliseBets(many, cfg).error.code).toBe('BET_LIMIT') // 57,000 > table limit
  })
})

// The racetrack (frontend) sends call bets as bundles of standard bets.
// These must all be legal spots and pay exactly like the real call bets.
describe('racetrack call bets', () => {
  const sp = (a, b) => insideKey('split', [a, b])
  const CALLS = {
    voisins: [[insideKey('trio', [0, 2, 3]), 2], [sp(4, 7), 1], [sp(12, 15), 1], [sp(18, 21), 1], [sp(19, 22), 1], [sp(32, 35), 1], [insideKey('corner', [25, 26, 28, 29]), 2]],
    tiers: [[sp(5, 8), 1], [sp(10, 11), 1], [sp(13, 16), 1], [sp(23, 24), 1], [sp(27, 30), 1], [sp(33, 36), 1]],
    orphelins: [['straight:1', 1], [sp(6, 9), 1], [sp(14, 17), 1], [sp(17, 20), 1], [sp(31, 34), 1]],
    zero: [[sp(0, 3), 1], [sp(12, 15), 1], ['straight:26', 1], [sp(32, 35), 1]],
  }
  const bets = (id, chip = 10) => CALLS[id].map(([key, u]) => ({ key, amount: u * chip }))
  const covers = (id) => [...new Set(CALLS[id].flatMap(([k]) => BETS.get(k).numbers))].sort((a, b) => a - b)
  const arc = (from, to) => {
    const out = []
    for (let i = WHEEL_ORDER.indexOf(from); ; i = (i + 1) % 37) {
      out.push(WHEEL_ORDER[i])
      if (WHEEL_ORDER[i] === to) break
    }
    return out.sort((a, b) => a - b)
  }

  it('uses only legal spots and covers the right part of the wheel', () => {
    for (const id of Object.keys(CALLS)) expect(normaliseBets(bets(id), cfg).error, id).toBeUndefined()
    expect(covers('voisins')).toEqual(arc(22, 25))
    expect(covers('tiers')).toEqual(arc(27, 33))
    expect(covers('zero')).toEqual(arc(12, 15))
    expect(new Set([...covers('voisins'), ...covers('tiers'), ...covers('orphelins')]).size).toBe(37)
  })

  it('pays the classic amounts (10 per chip)', () => {
    const win = (id, n) => settle(normaliseBets(bets(id), cfg).bets, n).totalWin
    expect(win('voisins', 0)).toBe(240) // 2 chips on the 0-2-3 trio, 12:1 back each
    expect(win('voisins', 26)).toBe(180) // corner 25-26-28-29, 2 chips
    expect(win('voisins', 4)).toBe(180)
    expect(win('tiers', 5)).toBe(180)
    expect(win('orphelins', 1)).toBe(360)
    expect(win('orphelins', 17)).toBe(360) // on two splits
    expect(win('zero', 26)).toBe(360)
    expect(win('tiers', 0)).toBe(0)
  })
})
