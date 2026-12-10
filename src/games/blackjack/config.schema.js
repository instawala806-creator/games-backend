import { z } from 'zod'

const coins = z.number().int().positive()
const pays = (keys) => z.object(Object.fromEntries(keys.map((k) => [k, z.number().int().min(1).max(1000)])))

export const blackjackConfigSchema = z
  .object({
    decks: z.number().int().min(1).max(8),
    dealerHitsSoft17: z.boolean(),
    blackjackPays: z.union([z.literal(1.5), z.literal(1.2)]), // 3:2 or 6:5
    insurance: z.boolean(),
    doubleAfterSplit: z.boolean(),
    maxHands: z.number().int().min(1).max(4),
    resplitAces: z.boolean(),
    hitSplitAces: z.boolean(),
    splitByValue: z.boolean(),
    chips: z.array(coins).min(1).max(8),
    minBet: coins,
    maxBet: coins,
    betStep: coins,
    sideBets: z.object({
      perfectPairs: z.object({ enabled: z.boolean(), max: coins, pays: pays(['perfect', 'coloured', 'mixed']) }),
      twentyOnePlusThree: z.object({ enabled: z.boolean(), max: coins, pays: pays(['suitedTrips', 'straightFlush', 'trips', 'straight', 'flush']) }),
    }),
    // Live multi-player tables. Older configs without this block get the defaults.
    live: z
      .object({
        tables: z.number().int().min(1).max(20),
        seats: z.number().int().min(1).max(7),
        betSeconds: z.number().int().min(5).max(60),
        insuranceSeconds: z.number().int().min(3).max(30),
        actionSeconds: z.number().int().min(5).max(60),
        resultSeconds: z.number().int().min(2).max(20),
        idleRounds: z.number().int().min(1).max(20),
        reconnectSeconds: z.number().int().min(5).max(120).default(20),
      })
      .default({ tables: 3, seats: 4, betSeconds: 15, insuranceSeconds: 8, actionSeconds: 15, resultSeconds: 5, idleRounds: 3, reconnectSeconds: 20 }),
  })
  .superRefine((c, ctx) => {
    const issue = (path, message) => ctx.addIssue({ code: 'custom', path, message })
    // Whole-coin payouts: 3:2, 6:5 and half-bet insurance need bets in tens.
    if (c.betStep % 10 !== 0) issue(['betStep'], 'betStep must be a multiple of 10.')
    if (c.minBet % c.betStep || c.maxBet % c.betStep) issue(['minBet'], 'Bet limits must be multiples of betStep.')
    if (c.chips.some((x) => x % c.betStep)) issue(['chips'], 'Every chip must be a multiple of betStep.')
    if ([...c.chips].sort((a, b) => a - b).join() !== c.chips.join()) issue(['chips'], 'Chips must be in ascending order.')
    if (c.minBet > c.maxBet) issue(['minBet'], 'Minimum is above the maximum.')
  })
