import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { env } from '../config/env.js'
import { Device } from '../models/Device.js'
import { logger } from '../utils/logger.js'

/**
 * Devices this account has signed in from, and what that is worth.
 *
 * FingerprintJS gives the browser a `visitorId`. It survives a cleared cache
 * and private mode, which makes it genuinely useful — and it is computed in
 * the browser, which means it can be read, copied and sent by anybody. On
 * its own it proves nothing, so it is never treated as a credential here.
 *
 * A device is "known" only when two things match: the fingerprint, and a
 * long random secret this server issued and set as an httpOnly cookie on
 * that browser. The cookie alone, replayed from another machine, fails the
 * fingerprint; the fingerprint alone, copied from a leak, fails the cookie.
 *
 * What that buys the player: a known device signs in with just a password,
 * while a device nobody has seen before has to answer a code as well. What
 * it buys the house: an honest count of how many accounts play from one
 * machine, which no cookie can be asked for.
 */

export const DEVICE_COOKIE = 'ng_device'
const DEVICE_TTL_MS = 180 * 24 * 60 * 60 * 1000

/** Switchable so tests can exercise both paths; the default comes from env. */
export const policy = { otpOnNewDevice: env.NEW_DEVICE_OTP }

const hash = (secret) => createHash('sha256').update(`${secret}:${env.JWT_SECRET}`).digest('hex')
const same = (a, b) => {
  const left = Buffer.from(String(a), 'utf8')
  const right = Buffer.from(String(b), 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

export function deviceCookieOptions() {
  return {
    httpOnly: true,
    secure: env.isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: DEVICE_TTL_MS,
  }
}

/** A fingerprint is only ever a 1–100 character opaque string. */
export const cleanVisitorId = (value) => {
  const id = String(value ?? '').trim()
  return /^[A-Za-z0-9_-]{8,100}$/.test(id) ? id : null
}

/**
 * Is this the browser it claims to be? Both halves must match, and the
 * device must belong to the account being signed in to.
 */
export async function recognise(userId, { visitorId, secret }) {
  const id = cleanVisitorId(visitorId)
  if (!id || !secret) return null
  const device = await Device.findOne({ user: userId, visitorId: id }).select('+secretHash')
  if (!device || device.expiresAt <= new Date()) return null
  if (!same(device.secretHash, hash(secret))) {
    logger.warn('device.secret_mismatch', { user: String(userId) })
    return null
  }
  return device
}

/**
 * Writes this browser down as one the account signs in from, and returns the
 * secret to set as its cookie. An unchanged device keeps its secret, so other
 * tabs and other sessions on the same browser stay known.
 */
export async function remember(userId, { visitorId, secret, userAgent = '', ip = '' }) {
  const id = cleanVisitorId(visitorId)
  if (!id) return { secret: null, known: false }

  const existing = await recognise(userId, { visitorId: id, secret })
  const keep = existing ? secret : randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + DEVICE_TTL_MS)

  await Device.findOneAndUpdate(
    { user: userId, visitorId: id },
    {
      $set: {
        secretHash: hash(keep),
        userAgent: String(userAgent).slice(0, 200),
        lastIp: String(ip).slice(0, 60),
        lastSeenAt: new Date(),
        expiresAt,
      },
      $setOnInsert: { user: userId, visitorId: id, label: 'This device' },
    },
    { upsert: true },
  )
  return { secret: keep, known: !!existing }
}

/** Forgets one browser — "sign out everywhere" and friends. */
export const forgetAll = (userId) => Device.deleteMany({ user: userId })

/** How many accounts have signed in from this browser. A fraud signal. */
export async function accountsOnDevice(visitorId) {
  const id = cleanVisitorId(visitorId)
  if (!id) return 0
  return (await Device.distinct('user', { visitorId: id })).length
}

export async function listDevices(userId, currentVisitorId = null) {
  const rows = await Device.find({ user: userId }).sort({ lastSeenAt: -1 }).lean()
  return rows.map((d) => ({
    id: d._id.toString(),
    label: d.label,
    userAgent: d.userAgent,
    lastSeenAt: d.lastSeenAt,
    current: !!currentVisitorId && d.visitorId === currentVisitorId,
  }))
}

export const removeDevice = (userId, id) => Device.deleteOne({ _id: id, user: userId })
