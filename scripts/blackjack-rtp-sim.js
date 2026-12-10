// Plays many rounds with basic strategy and prints the return to player.
//   node scripts/blackjack-rtp-sim.js [rounds]
import { randomInt } from 'node:crypto'
import { applyAction, availableActions, newRound } from '../src/games/blackjack/engine.js'
import { basicStrategy } from '../src/games/blackjack/basicStrategy.js'
import { buildDefaultBlackjackConfig } from '../src/games/blackjack/defaultConfig.js'

export function simulate(rounds, rules = buildDefaultBlackjackConfig(), rng = randomInt) {
  let wagered = 0
  let returned = 0
  for (let i = 0; i < rounds; i++) {
    let s = newRound({ bet: 100 }, rules, rng)
    while (s.phase !== 'settled') {
      const actions = availableActions(s, rules)
      const move = s.phase === 'insurance' ? 'no-insurance' : basicStrategy(s.hands[s.active].cards, s.dealer[0], actions)
      s = applyAction(s, actions.includes(move) ? move : 'hit', rules)
    }
    wagered += 100 // RTP is measured per initial bet, as published
    returned += s.returned - (s.wagered - 100)
  }
  return returned / wagered
}

if (process.argv[1]?.endsWith('blackjack-rtp-sim.js')) {
  const n = Number(process.argv[2] ?? 200_000)
  const t = Date.now()
  console.log(`${n} rounds: RTP ${(simulate(n) * 100).toFixed(2)}% (${((Date.now() - t) / 1000).toFixed(1)}s)`)
}
