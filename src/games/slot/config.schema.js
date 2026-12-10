import { z } from 'zod'

// Validation for an admin-editable slot configuration. A config that fails
// here can never be saved or used for a spin.
export const slotConfigSchema = z
  .object({
    rows: z.number().int().min(1).max(5),
    symbols: z.array(z.string().min(1)).min(3),
    wild: z.string(),
    reels: z.array(z.array(z.string()).min(10)).length(5),
    paylines: z.array(z.array(z.number().int().min(0))).min(1).max(50),
    paytable: z.record(z.string(), z.record(z.string(), z.number().min(0))),
    scatter: z.object({ symbol: z.string(), pays: z.record(z.string(), z.number().min(0)) }),
    freeSpins: z.object({
      awards: z.record(z.string(), z.number().int().min(0).max(100)),
      winMultiplier: z.number().min(1).max(10),
      maxPerSession: z.number().int().min(1).max(500),
    }),
    bets: z.array(z.number().positive()).min(1),
  })
  .superRefine((c, ctx) => {
    const known = new Set(c.symbols)
    for (const s of [c.wild, c.scatter.symbol]) {
      if (!known.has(s)) ctx.addIssue({ code: 'custom', message: `Unknown special symbol ${s}` })
    }
    c.reels.forEach((strip, i) =>
      strip.forEach((s) => {
        if (!known.has(s)) ctx.addIssue({ code: 'custom', message: `Reel ${i + 1} has unknown symbol ${s}` })
      }),
    )
    c.paylines.forEach((line, i) => {
      if (line.length !== c.reels.length || line.some((r) => r >= c.rows))
        ctx.addIssue({ code: 'custom', message: `Payline ${i + 1} is out of range` })
    })
    c.bets.forEach((b) => {
      if (!Number.isInteger(b / c.paylines.length))
        ctx.addIssue({ code: 'custom', message: `Bet ${b} is not a whole number of coins per line` })
    })
  })
