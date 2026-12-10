import { describe, expect, it } from 'vitest'
import { randomInt } from 'node:crypto'
import { applyAction, availableActions, handValue, newRound, perfectPairs, publicView, RANKS, SUITS, twentyOnePlusThree } from '../src/games/blackjack/engine.js'
import { buildDefaultBlackjackConfig } from '../src/games/blackjack/defaultConfig.js'
import { simulate } from '../scripts/blackjack-rtp-sim.js'

const rules = buildDefaultBlackjackConfig()
// 'AS' -> card code. Ranks A,2..10,J,Q,K; suits S,H,D,C.
const c = (name) => RANKS.indexOf(name.slice(0, -1)) + 13 * SUITS.indexOf(name.slice(-1))
// Deal order: player, dealer up, player, dealer hole, then the draws.
const deal = (cards, stakes = { bet: 100 }, r = rules) => newRound(stakes, r, randomInt, [...cards.map(c), ...Array(20).fill(c('2C'))])
const play = (s, ...moves) => moves.reduce((st, m) => applyAction(st, m, rules), s)

describe('blackjack hand values', () => {
  it('counts Aces as 11 or 1', () => {
    expect(handValue([c('AS'), c('6H')])).toEqual({ total: 17, soft: true })
    expect(handValue([c('AS'), c('6H'), c('9D')])).toEqual({ total: 16, soft: false })
    expect(handValue([c('AS'), c('AH'), c('9D')])).toEqual({ total: 21, soft: true })
    expect(handValue([c('KS'), c('QH'), c('2D')])).toEqual({ total: 22, soft: false })
  })
})

describe('blackjack round', () => {
  it('pays a natural 3:2 at once', () => {
    const s = deal(['AS', '9H', 'KD', '7C'])
    expect(s.phase).toBe('settled')
    expect(s.hands[0]).toMatchObject({ outcome: 'blackjack', payout: 250 })
  })

  it('dealer peeks with a ten up: a dealer blackjack ends the round, no moves', () => {
    const s = deal(['9S', 'KH', '9D', 'AC'])
    expect(s.phase).toBe('settled')
    expect(s.hands[0]).toMatchObject({ outcome: 'lose', payout: 0 })
    expect(s.dealer).toHaveLength(2)
  })

  it('both naturals push', () => {
    const s = deal(['AS', 'KH', 'QD', 'AC'])
    expect(s.hands[0]).toMatchObject({ outcome: 'push', payout: 100 })
  })

  it('offers insurance on an Ace; insurance pays 2:1 when the dealer has blackjack', () => {
    let s = deal(['9S', 'AH', '9D', 'KC'])
    expect(availableActions(s, rules)).toEqual(['insurance', 'no-insurance'])
    s = play(s, 'insurance')
    expect(s.phase).toBe('settled')
    expect(s.wagered).toBe(150)
    expect(s.insurance).toEqual({ bet: 50, payout: 150 })
    expect(s.returned).toBe(150) // main bet lost, insurance covers it: net 0
  })

  it('declined insurance, no dealer blackjack: play goes on', () => {
    const s = play(deal(['9S', 'AH', '9D', '7C']), 'no-insurance')
    expect(s.phase).toBe('player')
    expect(availableActions(s, rules)).toEqual(['hit', 'stand', 'double', 'split'])
  })

  it('dealer stands on soft 17 (and hits it under H17 rules)', () => {
    const s = play(deal(['10S', 'AH', '8D', '6C']), 'no-insurance', 'stand')
    expect(s.dealer).toHaveLength(2) // A-6 = soft 17, stands
    expect(s.hands[0]).toMatchObject({ outcome: 'win', payout: 200 })
    const h17 = { ...rules, dealerHitsSoft17: true }
    let t = newRound({ bet: 100 }, h17, randomInt, [c('10S'), c('AH'), c('8D'), c('6C'), c('2D'), ...Array(10).fill(c('2C'))])
    t = applyAction(applyAction(t, 'no-insurance', h17), 'stand', h17)
    expect(t.dealer.length).toBeGreaterThan(2)
  })

  it('a bust loses and the dealer does not draw', () => {
    const s = play(deal(['10S', '6H', '6D', '10C', 'KH']), 'hit')
    expect(s.hands[0].outcome).toBe('bust')
    expect(s.dealer).toHaveLength(2)
  })

  it('doubles for one card at twice the stake', () => {
    const s = play(deal(['6S', '6H', '5D', '10C', '10H', '10D']), 'double')
    expect(s.hands[0]).toMatchObject({ bet: 200, doubled: true, outcome: 'win', payout: 400 })
    expect(s.hands[0].cards).toHaveLength(3)
    expect(s.wagered).toBe(200)
  })

  it('splits a pair into two hands, each played in turn (double after split allowed)', () => {
    // 8,8 vs 6: split, hand 1 gets 3 then doubles (gets 10), hand 2 gets 10 and stands.
    let s = deal(['8S', '6H', '8D', '10C', '3H', '10H', '10D', '2C'])
    s = play(s, 'split')
    expect(s.hands).toHaveLength(2)
    expect(s.hands[0].cards.length).toBe(2)
    expect(availableActions(s, rules)).toContain('double')
    s = play(s, 'double')
    expect(s.active).toBe(1)
    s = play(s, 'stand')
    expect(s.phase).toBe('settled')
    expect(s.wagered).toBe(300)
    expect(s.hands.map((h) => h.bet)).toEqual([200, 100])
  })

  it('split Aces get one card each and 21 there is not a blackjack', () => {
    let s = deal(['AS', '6H', 'AD', '10C', 'KH', '5D', '10D'])
    s = play(s, 'split')
    expect(s.phase).toBe('settled') // both Ace hands done after one card
    expect(s.hands[0]).toMatchObject({ outcome: 'win', payout: 200 }) // A-K = 21, paid 1:1
    expect(s.hands[1].cards).toHaveLength(2)
  })

  it('limits splitting to four hands and refuses illegal moves', () => {
    let s = deal(['8S', '6H', '8D', '10C', '8H', '8C', '8S', '8D', '8H', '8C'])
    s = play(s, 'split', 'split', 'split')
    expect(s.hands).toHaveLength(4)
    expect(availableActions(s, rules)).not.toContain('split')
    expect(() => applyAction(s, 'split', rules)).toThrow(/not available/)
    expect(() => applyAction(deal(['10S', '6H', '7D', '10C']), 'insurance', rules)).toThrow()
  })

  it('never shows the hole card or the shoe before the round ends', () => {
    const s = deal(['10S', '6H', '7D', 'QC'])
    const v = publicView(s, rules)
    expect(v.dealer.cards).toEqual(['6H', null])
    expect(v.dealer.total).toBe(6)
    expect(JSON.stringify(v)).not.toMatch(/shoe|QC/)
  })
})

describe('blackjack side bets', () => {
  const pp = rules.sideBets.perfectPairs.pays
  const tt = rules.sideBets.twentyOnePlusThree.pays
  it('Perfect Pairs', () => {
    expect(perfectPairs(c('7H'), c('7H'), pp)?.kind).toBe('perfect')
    expect(perfectPairs(c('7H'), c('7D'), pp)?.kind).toBe('coloured')
    expect(perfectPairs(c('7H'), c('7S'), pp)?.kind).toBe('mixed')
    expect(perfectPairs(c('7H'), c('8H'), pp)).toBeNull()
  })
  it('21+3', () => {
    const k = (...n) => twentyOnePlusThree(n.map(c), tt)?.kind ?? null
    expect(k('9H', '9H', '9H')).toBe('suitedTrips')
    expect(k('9H', '10H', 'JH')).toBe('straightFlush')
    expect(k('9H', '9S', '9D')).toBe('trips')
    expect(k('QH', 'KS', 'AD')).toBe('straight')
    expect(k('AH', '2S', '3D')).toBe('straight')
    expect(k('KH', 'AS', '2D')).toBeNull()
    expect(k('2H', '7H', 'KH')).toBe('flush')
  })
  it('settles side bets with the round', () => {
    const s = deal(['7H', '9S', '7H', '10C', '10D'], { bet: 100, side: { pairs: 10, threes: 10 } })
    expect(s.side.pairs).toEqual({ bet: 10, kind: 'perfect', payout: 260 })
    expect(s.side.threes).toEqual({ bet: 10, kind: null, payout: 0 })
    expect(s.wagered).toBe(120)
  })
})

describe('blackjack return to player', () => {
  it('basic strategy returns about 99.5% of the main bet', () => {
    const rtp = simulate(20_000)
    expect(rtp).toBeGreaterThan(0.965)
    expect(rtp).toBeLessThan(1.025)
  })
})
