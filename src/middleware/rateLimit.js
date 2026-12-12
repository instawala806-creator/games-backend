import { rateLimit } from 'express-rate-limit'
import { env } from '../config/env.js'

const message = (msg) => ({ error: { code: 'RATE_LIMITED', message: msg } })

export const apiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 300,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: message('Too many requests. Please slow down.'),
})

// Sign-in / sign-up: strict per IP; successful logins don't count.
export const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: message('Too many attempts. Please wait a few minutes and try again.'),
})

// Anything that sends an email or an SMS. The code service already caps a
// single address; this caps one source hammering many of them. Successful
// requests count too — a flood of them is exactly what is being stopped.
export const otpLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: env.OTP_RATE_LIMIT,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: message('Too many codes requested. Please wait a few minutes and try again.'),
})

// Spins: per signed-in user.
export const spinLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  keyGenerator: (req) => req.user._id.toString(),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: message('You are spinning too fast. Please wait a moment.'),
})
