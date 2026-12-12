import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import jwt from 'jsonwebtoken'
import { env } from '../config/env.js'
import { Passkey } from '../models/Passkey.js'
import { User } from '../models/User.js'
import { AppError, badRequest, unauthorized } from '../utils/AppError.js'
import { logger } from '../utils/logger.js'

/**
 * Passkeys — "sign in with your fingerprint", done the way it actually works.
 *
 * The fingerprint never reaches this server and never could: the sensor
 * unlocks a private key held by the phone or laptop, and that key signs a
 * one-off challenge. All this server keeps is the public half, which can
 * check a signature and cannot produce one. So a copy of this collection
 * signs nobody in, and there is no biometric here to leak.
 *
 * Two things make it safe rather than merely convenient:
 *   - the challenge is issued by the server, used once, and carried in a
 *     short-lived httpOnly cookie, so a signature cannot be replayed;
 *   - the authenticator's own use counter must go up every time, which is
 *     how a cloned authenticator gives itself away.
 */

export const WEBAUTHN_COOKIE = 'ng_webauthn'
const CHALLENGE_SECONDS = 300

const b64 = (bytes) => Buffer.from(bytes).toString('base64url')
const bytes = (b64url) => new Uint8Array(Buffer.from(b64url, 'base64url'))

export function challengeCookieOptions() {
  return {
    httpOnly: true,
    secure: env.isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: CHALLENGE_SECONDS * 1000,
  }
}

const signChallenge = (challenge, purpose, userId = null) =>
  jwt.sign({ challenge, purpose, uid: userId, typ: 'webauthn' }, env.JWT_SECRET, {
    expiresIn: CHALLENGE_SECONDS,
    algorithm: 'HS256',
  })

function readChallenge(token, purpose) {
  if (!token) throw badRequest('CHALLENGE_EXPIRED', 'That took too long. Please try again.')
  let payload
  try {
    payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] })
  } catch {
    throw badRequest('CHALLENGE_EXPIRED', 'That took too long. Please try again.')
  }
  if (payload.typ !== 'webauthn' || payload.purpose !== purpose) {
    throw badRequest('CHALLENGE_EXPIRED', 'That took too long. Please try again.')
  }
  return payload
}

const expected = () => ({ expectedOrigin: env.webAuthn.origins, expectedRPID: env.webAuthn.rpId })

// ------------------------------------------------------------- registering

/** Options for adding a passkey to an account that is already signed in. */
export async function beginRegistration(user) {
  const existing = await Passkey.find({ user: user._id }, { credentialId: 1, transports: 1 }).lean()
  const options = await generateRegistrationOptions({
    rpName: env.webAuthn.rpName,
    rpID: env.webAuthn.rpId,
    userID: new TextEncoder().encode(user._id.toString()),
    userName: user.email,
    userDisplayName: user.username,
    attestationType: 'none',
    // The same key may not be enrolled twice on one account.
    excludeCredentials: existing.map((p) => ({ id: p.credentialId, transports: p.transports })),
    authenticatorSelection: {
      residentKey: 'preferred', // so it can be used without typing anything
      userVerification: 'preferred', // the fingerprint / face / PIN step
    },
  })
  return { options, challengeToken: signChallenge(options.challenge, 'register', user._id.toString()) }
}

/** Stores the public half of a new passkey. */
export async function finishRegistration(user, { response, challengeToken, label }) {
  const payload = readChallenge(challengeToken, 'register')
  if (payload.uid !== user._id.toString()) throw badRequest('CHALLENGE_EXPIRED', 'That took too long. Please try again.')

  let verification
  try {
    verification = await verifyRegistrationResponse({ response, expectedChallenge: payload.challenge, ...expected() })
  } catch (err) {
    throw badRequest('PASSKEY_REJECTED', err.message)
  }
  if (!verification.verified) throw badRequest('PASSKEY_REJECTED', 'That passkey could not be confirmed.')

  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo
  const existing = await Passkey.findOne({ credentialId: credential.id }).lean()
  if (existing) {
    throw new AppError(409, 'PASSKEY_EXISTS', 'That passkey is already registered.')
  }

  const saved = await Passkey.create({
    user: user._id,
    credentialId: credential.id,
    publicKey: b64(credential.publicKey),
    counter: credential.counter ?? 0,
    transports: credential.transports ?? [],
    deviceType: credentialDeviceType,
    backedUp: credentialBackedUp,
    label: (label ?? '').trim().slice(0, 40) || 'Passkey',
  })
  logger.info('auth.passkey_added', { user: user._id.toString() })
  return publicPasskey(saved)
}

// ---------------------------------------------------------------- signing in

/**
 * Options for signing in with a passkey. No credentials are listed: the
 * browser offers whichever passkey it holds for this site, so the page never
 * has to ask who you are first — and never tells a stranger whether an
 * account exists.
 */
export async function beginLogin() {
  const options = await generateAuthenticationOptions({
    rpID: env.webAuthn.rpId,
    userVerification: 'preferred',
  })
  return { options, challengeToken: signChallenge(options.challenge, 'login') }
}

/** Checks the signature and says whose account it was. */
export async function finishLogin({ response, challengeToken }) {
  const payload = readChallenge(challengeToken, 'login')
  const record = await Passkey.findOne({ credentialId: response?.id })
  if (!record) throw unauthorized('That passkey is not registered here.')

  let verification
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: payload.challenge,
      ...expected(),
      credential: {
        id: record.credentialId,
        publicKey: bytes(record.publicKey),
        counter: record.counter,
        transports: record.transports,
      },
    })
  } catch (err) {
    throw unauthorized(err.message)
  }
  if (!verification.verified) throw unauthorized('That passkey could not be confirmed.')

  // A counter that has not moved means the same assertion twice, or a clone.
  const { newCounter } = verification.authenticationInfo
  if (record.counter > 0 && newCounter <= record.counter) {
    logger.error('auth.passkey_counter_reuse', { user: record.user.toString(), stored: record.counter, got: newCounter })
    throw unauthorized('That passkey could not be confirmed. Please sign in with your password.')
  }

  record.counter = newCounter
  record.lastUsedAt = new Date()
  await record.save()

  const user = await User.findById(record.user)
  if (!user) throw unauthorized('That passkey is not registered here.')
  if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.')
  return user
}

// ------------------------------------------------------------------ listing

const publicPasskey = (p) => ({
  id: p._id.toString(),
  label: p.label,
  backedUp: p.backedUp,
  createdAt: p.createdAt,
  lastUsedAt: p.lastUsedAt,
})

export async function listPasskeys(userId) {
  const rows = await Passkey.find({ user: userId }).sort({ createdAt: -1 }).lean()
  return rows.map((p) => publicPasskey({ ...p, _id: p._id }))
}

export async function removePasskey(userId, id) {
  const gone = await Passkey.findOneAndDelete({ _id: id, user: userId })
  if (!gone) throw badRequest('NOT_FOUND', 'That passkey is not on your account.')
  logger.info('auth.passkey_removed', { user: String(userId) })
}
