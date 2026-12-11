// House rules for Brass Ascent. Admins can change these later; each change
// bumps the game's config version, which is stamped on every round.
//
// The salt is public on purpose: it is part of the published commitment, so
// anyone can recompute a crash point from a revealed seed. It must never
// change once a chain is in play — a new salt means a new chain.
export function buildDefaultCrashConfig() {
  return {
    houseEdge: 0.03, // 97% RTP at every cash-out target
    growthRate: 0.11552453009332421, // ln 2 / 6 -> 2.00× at six seconds
    salt: 'nocturne-gold-brass-ascent-v1',
    chainLength: 20_000,

    chips: [10, 50, 100, 500, 1000, 5000],
    minBet: 10,
    maxBet: 50_000,
    maxProfit: 1_000_000, // most one bet can win above its stake
    maxMultiplier: 1_000_000, // 10,000.00× — the climb stops here

    // Crash is one shared result: everybody still flying wins together, so
    // the table's risk is the sum of the room's bets, not an average over
    // them. These two caps are what keep one round from outrunning the bank.
    maxRoundStake: 2_000_000, // everything on the board in one round
    maxUserRoundStake: 100_000, // one player across all their slots

    betSlots: 2, // two independent bets, the way the floor plays it
    autoCashOut: { min: 101, max: 1_000_000 }, // 1.01× … 10,000.00×

    betSeconds: 7,
    resultSeconds: 4,
    tickMs: 100,
    historyLength: 40,
  }
}
