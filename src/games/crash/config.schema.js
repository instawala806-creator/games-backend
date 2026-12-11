import { z } from 'zod'

const coins = z.number().int().positive()
const hundredths = z.number().int().min(100)

export const crashConfigSchema = z
  .object({
    houseEdge: z.number().min(0).max(0.2),
    growthRate: z.number().gt(0).max(2),
    salt: z.string().min(8).max(128),
    chainLength: z.number().int().min(100).max(1_000_000),

    chips: z.array(coins).min(1).max(8),
    minBet: coins,
    maxBet: coins,
    maxProfit: coins,
    maxMultiplier: hundredths,
    maxRoundStake: coins,
    maxUserRoundStake: coins,

    betSlots: z.number().int().min(1).max(4),
    autoCashOut: z.object({ min: hundredths, max: hundredths }),

    betSeconds: z.number().int().min(3).max(60),
    resultSeconds: z.number().int().min(1).max(30),
    tickMs: z.number().int().min(50).max(1000),
    historyLength: z.number().int().min(5).max(200),
  })
  .superRefine((c, ctx) => {
    if ([...c.chips].sort((a, b) => a - b).join() !== c.chips.join()) {
      ctx.addIssue({ code: 'custom', path: ['chips'], message: 'Chips must be in ascending order.' })
    }
    if (c.minBet > c.maxBet) ctx.addIssue({ code: 'custom', path: ['minBet'], message: 'Minimum bet is above the maximum.' })
    if (c.chips.some((x) => x < c.minBet || x > c.maxBet)) {
      ctx.addIssue({ code: 'custom', path: ['chips'], message: 'Every chip must sit inside the table limits.' })
    }
    if (c.autoCashOut.min > c.autoCashOut.max) {
      ctx.addIssue({ code: 'custom', path: ['autoCashOut'], message: 'Auto cash-out minimum is above the maximum.' })
    }
    if (c.maxUserRoundStake < c.maxBet) {
      ctx.addIssue({ code: 'custom', path: ['maxUserRoundStake'], message: 'A player must be able to place at least one maximum bet.' })
    }
    if (c.maxRoundStake < c.maxUserRoundStake) {
      ctx.addIssue({ code: 'custom', path: ['maxRoundStake'], message: 'The table cap must be at least one player’s cap.' })
    }
    if (c.autoCashOut.max > c.maxMultiplier) {
      ctx.addIssue({ code: 'custom', path: ['autoCashOut'], message: 'Auto cash-out cannot exceed the top multiplier.' })
    }
  })
