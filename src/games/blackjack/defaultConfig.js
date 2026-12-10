// House rules for Twenty-One Noir, as printed on the table. These match the
// most common online blackjack today: 6 decks, dealer stands on all 17s,
// blackjack pays 3:2, insurance 2:1, double on any two cards (also after a
// split), split up to four hands, split Aces get one card each, plus the two
// most popular side bets. Theoretical return with basic strategy: ~99.5%.
export function buildDefaultBlackjackConfig() {
  return {
    decks: 6,
    dealerHitsSoft17: false,
    blackjackPays: 1.5,
    insurance: true,
    doubleAfterSplit: true,
    maxHands: 4,
    resplitAces: false,
    hitSplitAces: false,
    splitByValue: true,
    chips: [10, 50, 100, 500, 1000, 5000],
    minBet: 10,
    maxBet: 5000,
    betStep: 10,
    sideBets: {
      perfectPairs: { enabled: true, max: 500, pays: { perfect: 25, coloured: 12, mixed: 6 } },
      twentyOnePlusThree: { enabled: true, max: 500, pays: { suitedTrips: 100, straightFlush: 40, trips: 30, straight: 10, flush: 5 } },
    },
    // Live tables: 4 seats each, timed betting and turns (a player who runs out
    // of time stands), and a seat is freed after `idleRounds` rounds without a bet.
    live: { tables: 3, seats: 4, betSeconds: 15, insuranceSeconds: 8, actionSeconds: 15, resultSeconds: 5, idleRounds: 3, reconnectSeconds: 20 },
  }
}
