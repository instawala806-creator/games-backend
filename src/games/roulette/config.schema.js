import { z } from 'zod'
import { PAYOUTS } from './rules.js'

const coins = z.number().int().positive()

export const rouletteConfigSchema = z
  .object({
    variant: z.literal('european'),
    chips: z.array(coins).min(1).max(8),
    minChip: coins,
    minTotalBet: coins,
    maxTotalBet: coins,
    maxPositions: z.number().int().min(1).max(200),
    maxBet: z.object(Object.fromEntries(Object.keys(PAYOUTS).map((t) => [t, coins]))),
  })
  .superRefine((c, ctx) => {
    if ([...c.chips].sort((a, b) => a - b).join() !== c.chips.join()) ctx.addIssue({ code: 'custom', path: ['chips'], message: 'Chips must be in ascending order.' })
    if (c.chips.some((x) => x % c.minChip !== 0)) ctx.addIssue({ code: 'custom', path: ['chips'], message: 'Every chip must be a multiple of minChip.' })
    if (c.minTotalBet > c.maxTotalBet) ctx.addIssue({ code: 'custom', path: ['minTotalBet'], message: 'Minimum is above the maximum.' })
  })
