import { z } from 'zod'
import { PASSWORD_MAX, passwordProblems } from './security/passwordPolicy.js'

const username = z
  .string()
  .trim()
  .min(3, 'Use at least 3 characters.')
  .max(20, 'Use at most 20 characters.')
  .regex(/^[A-Za-z0-9_]+$/, 'Letters, numbers and underscores only.')
const email = z.string().trim().toLowerCase().max(254).pipe(z.email('Enter a valid email address.'))

// What FingerprintJS computed in the browser. Opaque, never trusted on its
// own, and optional: a browser that blocks it still signs in.
const visitorId = z.string().trim().regex(/^[A-Za-z0-9_-]{8,100}$/).optional()
const phone = z.string().trim().min(6, 'Enter your mobile number.').max(20)
const code = z.string().trim().regex(/^[0-9]{6}$/, 'Enter the 6-digit code.')
const channel = z.enum(['email', 'phone'])

// Step one of signing up: nothing is created until both codes come back.
// A single field being confirmed where it is typed, before any account
// exists. The value travels with the code, so the server never has to
// remember a half-finished form.
export const signupCodeSchema = z.object({ channel, value: z.string().trim().min(3).max(254) })
export const signupConfirmSchema = z.object({ channel, value: z.string().trim().min(3).max(254), code })

// The finished form. Both fields arrive with the note proving each was
// confirmed; without them the account is refused.
export const signupSchema = z
  .object({
    username,
    email,
    phone,
    password: z.string().max(PASSWORD_MAX, `Use at most ${PASSWORD_MAX} characters.`),
    emailProof: z.string().min(10).max(1000),
    phoneProof: z.string().min(10).max(1000),
    acceptTerms: z.literal(true, { error: 'Please confirm you are 18+ and accept the terms.' }),
    visitorId,
  })
  .superRefine((v, ctx) => {
    const problems = passwordProblems(v.password, v)
    if (problems.length) ctx.addIssue({ code: 'custom', path: ['password'], message: problems[0] })
  })

// Sign in with an email address, a phone number or a username.
export const loginSchema = z.object({
  identifier: z.string().trim().min(1, 'Enter your email, phone or username.').max(254),
  password: z.string().min(1, 'Enter your password.').max(PASSWORD_MAX),
  visitorId,
})

// The code a sign-in from an unknown browser asks for.
export const loginVerifySchema = z.object({ challengeToken: z.string().min(10).max(2000), code, visitorId })

export const emailCodeSchema = z.object({ code })
export const phoneStartSchema = z.object({ phone })
export const phoneConfirmSchema = z.object({ phone, code })
export const visitorQuery = z.object({ visitorId: z.string().trim().max(100).optional() })

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Enter your current password.').max(PASSWORD_MAX),
  newPassword: z.string().max(PASSWORD_MAX, `Use at most ${PASSWORD_MAX} characters.`),
})

export const spinSchema = z.object({
  bet: z.number().int().positive().max(1_000_000),
  requestId: z.uuid('requestId must be a UUID.'),
})

export const rouletteSpinSchema = z.object({
  bets: z
    .array(z.object({ key: z.string().min(1).max(32), amount: z.number().int().positive().max(1_000_000) }))
    .min(1, 'Place at least one bet.')
    .max(400),
  requestId: z.uuid('requestId must be a UUID.'),
})

export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  gameId: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
})

const coinAmount = z.number().int().min(0).max(1_000_000)
export const blackjackDealSchema = z.object({
  bet: coinAmount,
  side: z.object({ pairs: coinAmount.optional(), threes: coinAmount.optional() }).strict().optional(),
  requestId: z.uuid(),
})
export const blackjackActionSchema = z.object({
  roundId: z.string().regex(/^[a-f0-9]{24}$/),
  action: z.enum(['hit', 'stand', 'double', 'split', 'insurance', 'no-insurance']),
  seq: z.number().int().min(0),
  requestId: z.uuid(),
})

export const crashRoundsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
})

// ------------------------------------------------------------- admin panel

const objectId = z.string().regex(/^[a-f0-9]{24}$/, 'Not a valid id.')

export const adminUsersQuery = z.object({
  query: z.string().trim().max(60).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  role: z.enum(['user', 'admin']).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
})

export const adminUserPatch = z
  .object({
    status: z.enum(['active', 'suspended']).optional(),
    role: z.enum(['user', 'admin']).optional(),
  })
  .strict()
  .refine((b) => b.status !== undefined || b.role !== undefined, { message: 'Nothing to change.' })

export const adminAdjustSchema = z
  .object({
    // Bounded on purpose: a slipped keystroke should not mint a fortune.
    amount: z.number().int().min(-10_000_000).max(10_000_000).refine((n) => n !== 0, { message: 'Enter an amount.' }),
    note: z.string().trim().min(3, 'Say why, for the record.').max(200),
  })
  .strict()

export const adminGamePatch = z
  .object({
    enabled: z.boolean().optional(),
    status: z.enum(['available', 'coming-soon', 'maintenance']).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'Nothing to change.' })

export const adminRoundsQuery = z.object({
  gameId: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
  userId: objectId.optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
})

export const adminActivityQuery = z.object({
  action: z.string().regex(/^[a-z0-9_.]{1,40}$/).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
})

export const adminIdParam = z.object({ id: objectId })
export const adminGameParam = z.object({ gameId: z.string().regex(/^[a-z0-9-]{1,32}$/) })
