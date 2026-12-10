// House rules for Velvet Wheel. Admins can change limits later; each change
// bumps the game's config version, which is stamped on every round.
export function buildDefaultRouletteConfig() {
  return {
    variant: 'european',
    chips: [10, 50, 100, 500, 1000, 5000],
    minChip: 10,
    minTotalBet: 10,
    maxTotalBet: 50_000,
    maxPositions: 160,
    // Per-spot limits, scaled so every bet type risks a similar maximum payout.
    maxBet: {
      straight: 1000,
      split: 2000,
      street: 3000,
      trio: 3000,
      corner: 4000,
      basket: 4000,
      line: 6000,
      dozen: 10_000,
      column: 10_000,
      red: 20_000,
      black: 20_000,
      odd: 20_000,
      even: 20_000,
      low: 20_000,
      high: 20_000,
    },
  }
}
