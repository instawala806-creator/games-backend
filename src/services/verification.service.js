import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'
import { env } from '../config/env.js'
import { VerificationCode } from '../models/VerificationCode.js'
import { AppError, badRequest } from '../utils/AppError.js'
import { logger } from '../utils/logger.js'
import { maskEmail, maskPhone } from '../security/phone.js'
import { sendEmail, sendOtpSms } from './messaging/index.js'

/**
 * One-time codes, for email and for SMS.
 *
 * A six-digit code is only as good as the limits around it: a million
 * possibilities falls to a few thousand guesses a second if nothing is
 * counting. So every code here dies in ten minutes, allows five wrong
 * guesses and then dies anyway, can be asked for again only once a minute
 * and only five times in all, and is stored as a keyed hash rather than as
 * itself. Asking for a code twice replaces the first: there is never more
 * than one live code for the same address and the same purpose.
 */

export const PURPOSE = {
  SIGNUP: 'signup',
  LOGIN: 'login',
  ADD_PHONE: 'add-phone',
  VERIFY_EMAIL: 'verify-email',
}

export const CODE_TTL_MS = 10 * 60 * 1000
export const RESEND_COOLDOWN_MS = 60 * 1000
const MAX_SENDS = 5
const MAX_ATTEMPTS = 5

const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0')

// Keyed with the server's secret, so the stored value is useless to anyone
// holding a copy of the database alone.
const hashCode = (channel, target, purpose, code) =>
  createHmac('sha256', env.JWT_SECRET).update(`${channel}:${target}:${purpose}:${code}`).digest('hex')

const sameHash = (a, b) => {
  const left = Buffer.from(String(a), 'utf8')
  const right = Buffer.from(String(b), 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

const seconds = (ms) => Math.max(0, Math.ceil(ms / 1000))

const tooSoon = (retryAfter) =>
  new AppError(429, 'CODE_COOLDOWN', `Please wait ${retryAfter} second${retryAfter === 1 ? '' : 's'} before asking for another code.`, {
    retryAfter,
  })

/** What the person should be told the code went to, never the whole thing. */
export const maskTarget = (channel, target) => (channel === 'email' ? maskEmail(target) : maskPhone(target))

/**
 * Sends a fresh code, replacing any that is still live for the same address
 * and purpose. Returns what the page needs to show, and nothing else — the
 * code is in the reply only when no channel is configured and the server is
 * not in production, which is how local development reads it.
 */
export async function requestCode({ channel, target, purpose, user = null, allowExisting = false }) {
  const existing = await VerificationCode.findOne({ channel, target, purpose }).lean()
  if (existing && existing.expiresAt > new Date()) {
    const waited = Date.now() - new Date(existing.lastSentAt).getTime()
    if (waited < RESEND_COOLDOWN_MS) {
      // A code sent moments ago is still the code. Where the caller can live
      // with that — a second sign-in attempt, say — say so instead of
      // refusing, rather than sending the same person two messages a minute.
      if (!allowExisting) throw tooSoon(seconds(RESEND_COOLDOWN_MS - waited))
      return {
        channel,
        sentTo: maskTarget(channel, target),
        delivered: true,
        reused: true,
        expiresIn: seconds(new Date(existing.expiresAt).getTime() - Date.now()),
        resendIn: seconds(RESEND_COOLDOWN_MS - waited),
      }
    }
    if (existing.sendCount >= MAX_SENDS) {
      throw new AppError(429, 'CODE_LIMIT', 'Too many codes have been sent to this address. Please try again later.')
    }
  }


  const code = newCode()
  const expiresAt = new Date(Date.now() + CODE_TTL_MS)
  const fresh = !existing || existing.expiresAt <= new Date()
  await VerificationCode.findOneAndUpdate(
    { channel, target, purpose },
    {
      $set: {
        codeHash: hashCode(channel, target, purpose, code),
        user: user ?? null,
        attempts: 0,
        lastSentAt: new Date(),
        consumedAt: null,
        expiresAt,
        // A code that had already expired starts the count again; one that
        // is still live is being re-sent, and that is what is being capped.
        ...(fresh ? { sendCount: 1 } : {}),
      },
      $setOnInsert: { channel, target, purpose },
      ...(fresh ? {} : { $inc: { sendCount: 1 } }),
    },
    { upsert: true, returnDocument: 'after' },
  )

  const minutes = Math.round(CODE_TTL_MS / 60000)
  let delivered = false
  try {
    if (channel === 'email') {
      ;({ delivered } = await sendEmail({
        to: target,
        subject: `${env.APP_NAME}: your verification code is ${code}`,
        text: `Your ${env.APP_NAME} verification code is ${code}. It expires in ${minutes} minutes.\n\nIf you did not ask for this, you can ignore this message — nobody can use the code without it.`,
        html: emailHtml(code, minutes),
      }))
    } else {
      ;({ delivered } = await sendOtpSms({ phone: target, code }))
    }
  } catch (err) {
    // The code is already stored; leaving it there would make the next
    // attempt look like a flood. Clear it so the person can try again now.
    await VerificationCode.deleteOne({ channel, target, purpose })
    throw new AppError(502, 'SEND_FAILED', err.message)
  }

  if (!delivered) logger.warn('verification.not_delivered', { channel, target: maskTarget(channel, target), purpose, code })

  return {
    channel,
    sentTo: maskTarget(channel, target),
    delivered,
    expiresIn: seconds(CODE_TTL_MS),
    resendIn: seconds(RESEND_COOLDOWN_MS),
    // Development convenience only, and only when nothing was actually sent.
    ...(!env.isProd && !delivered ? { devCode: code } : {}),
  }
}

/**
 * Checks a code and uses it up. A wrong guess costs one of five; running out
 * destroys the code, so a guessing run has to start again from a code it
 * cannot see. Returns the document's `user`, which is what the caller
 * started the code for.
 */
export async function consumeCode({ channel, target, purpose, code }) {
  const doc = await VerificationCode.findOne({ channel, target, purpose }).select('+codeHash').lean()
  if (!doc || doc.expiresAt <= new Date()) {
    throw badRequest('CODE_INVALID', 'That code has expired. Ask for a new one.')
  }
  if (!sameHash(doc.codeHash, hashCode(channel, target, purpose, String(code ?? '')))) {
    const left = MAX_ATTEMPTS - (doc.attempts + 1)
    if (left <= 0) {
      await VerificationCode.deleteOne({ _id: doc._id })
      throw badRequest('CODE_INVALID', 'Too many wrong codes. Ask for a new one.')
    }
    await VerificationCode.updateOne({ _id: doc._id }, { $inc: { attempts: 1 } })
    throw badRequest('CODE_INVALID', `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`)
  }
  await VerificationCode.deleteOne({ _id: doc._id })
  return { user: doc.user ?? null }
}

/** Throws away a code without using it — a sign-up that was abandoned. */
export const dropCode = (channel, target, purpose) => VerificationCode.deleteOne({ channel, target, purpose })

function emailHtml(code, minutes) {
  return `<!doctype html><html><body style="margin:0;background:#0a1d16;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif">
  <div style="max-width:480px;margin:0 auto;padding:40px 24px;color:#e8e3d6">
    <h1 style="margin:0 0 8px;font-size:20px;color:#d9b873">${env.APP_NAME}</h1>
    <p style="margin:0 0 24px;color:#9fb0a7">Here is the code you asked for.</p>
    <p style="margin:0 0 24px;font-size:34px;letter-spacing:10px;font-weight:700;color:#fff">${code}</p>
    <p style="margin:0 0 8px;color:#9fb0a7">It expires in ${minutes} minutes.</p>
    <p style="margin:0;color:#6f8179;font-size:13px">If you did not ask for this, ignore this message. Nobody can use the code without it.</p>
  </div></body></html>`
}
