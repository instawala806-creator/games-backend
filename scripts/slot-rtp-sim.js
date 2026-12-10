// Monte-Carlo check of a slot config's return-to-player (RTP) and hit rate.
// Usage: npm run sim:slot -- [spins]
import { spin } from '../src/games/slot/engine.js'
import { buildDefaultSlotConfig } from '../src/games/slot/defaultConfig.js'
import { slotConfigSchema } from '../src/games/slot/config.schema.js'

const N = Number(process.argv[2] ?? 2_000_000)
const config = slotConfigSchema.parse(buildDefaultSlotConfig())
const rand = (max) => Math.floor(Math.random() * max) // fast PRNG: simulation only
const bet = config.bets[0]

let wagered = 0, returned = 0, hits = 0, fsTriggers = 0, fsReturn = 0, scatterReturn = 0, maxWin = 0
for (let i = 0; i < N; i++) {
  wagered += bet
  const r = spin(config, rand, { totalBet: bet })
  returned += r.totalWin
  scatterReturn += r.scatter.payout
  if (r.totalWin > 0) hits++
  let left = r.freeSpinsAwarded
  let played = 0
  if (left) fsTriggers++
  let roundWin = r.totalWin
  while (left > 0 && played < config.freeSpins.maxPerSession) {
    const f = spin(config, rand, { totalBet: bet, freeSpin: true })
    returned += f.totalWin
    fsReturn += f.totalWin
    roundWin += f.totalWin
    left += Math.min(f.freeSpinsAwarded, config.freeSpins.maxPerSession - played - left) - 1
    played++
  }
  if (roundWin > maxWin) maxWin = roundWin
}
const pct = (x) => ((x / wagered) * 100).toFixed(2) + '%'
console.log(`spins            ${N.toLocaleString()}`)
console.log(`RTP              ${pct(returned)}`)
console.log(`  base lines     ${pct(returned - fsReturn - scatterReturn)}`)
console.log(`  scatter pays   ${pct(scatterReturn)}`)
console.log(`  free spins     ${pct(fsReturn)}`)
console.log(`hit rate         ${((hits / N) * 100).toFixed(2)}%`)
console.log(`free spins every ${(N / Math.max(fsTriggers, 1)).toFixed(0)} spins`)
console.log(`biggest round    ${(maxWin / bet).toFixed(0)}x bet`)
