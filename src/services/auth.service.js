import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { env } from '../config/env.js'
import { User } from '../models/User.js'
import { Transaction } from '../models/Transaction.js'
import { AppError, badRequest, conflict, unauthorized } from '../utils/AppError.js'
import { passwordProblems } from '../security/passwordPolicy.js'
import { normalisePhone } from '../security/phone.js'

export const SESSION_COOKIE = 'ng_session'
const BCRYPT_ROUNDS = 12
// Per-account lockout (on top of the per-IP rate limit).
export const MAX_FAILED_LOGINS = 5
export const LOCK_MINUTES = 15
// Sessions older than this are silently re-issued, so active players stay signed in.
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000

// Compared against when the account is unknown, so response time doesn't
// reveal whether an account exists.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser', BCRYPT_ROUNDS)

export function signSession(user) {
  return jwt.sign({ sub: user._id.toString(), role: user.role, tv: user.tokenVersion ?? 0 }, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN,
    algorithm: 'HS256',
  })
}

export function verifySession(token) {
  if (!token) return null
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] })
    // Session tokens carry no `typ`. Anything that does was minted for another
    // purpose (a socket ticket) and must never stand in for a session.
    return payload.typ ? null : payload
  } catch {
    return null
  }
}

// ------------------------------------------------------------ socket tickets
// The realtime server can sit on a different origin from the site (Vercel in
// front, Render behind): a browser will not send the session cookie there, so
// the socket has no way to say who it belongs to. The page asks the API — over
// its own origin, where the cookie does work — for a short-lived ticket and
// hands that to the socket on connect. The ticket is signed with the same
// secret, names the same account, and dies in two minutes, so nothing lasting
// is ever exposed to a URL, a log or another tab.

const SOCKET_TICKET_SECONDS = 120

export const socketTicketSeconds = SOCKET_TICKET_SECONDS

export function signSocketTicket(user) {
  return jwt.sign({ sub: user._id.toString(), tv: user.tokenVersion ?? 0, typ: 'socket' }, env.JWT_SECRET, {
    expiresIn: SOCKET_TICKET_SECONDS,
    algorithm: 'HS256',
  })
}

export function verifySocketTicket(token) {
  if (!token) return null
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] })
    return payload.typ === 'socket' ? payload : null
  } catch {
    return null
  }
}

// ------------------------------------------------------------ proof tokens
// A field confirmed before the account exists. The code goes to the address
// or the number, comes back, and this is what the browser is handed in its
// place: a signed note saying "this channel, this exact value, confirmed",
// good for half an hour. The account is created only against two of these,
// so nothing half-finished is ever held server-side, and a note for one
// address cannot be passed off as a note for another.

const PROOF_TOKEN_SECONDS = 30 * 60

export const proofTokenSeconds = PROOF_TOKEN_SECONDS

export function signProofToken(channel, value) {
  return jwt.sign({ ch: channel, val: String(value), typ: 'proof' }, env.JWT_SECRET, {
    expiresIn: PROOF_TOKEN_SECONDS,
    algorithm: 'HS256',
  })
}

/** True only for a note of this channel naming this very value. */
export function verifyProofToken(token, channel, value) {
  if (!token) return false
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] })
    return payload.typ === 'proof' && payload.ch === channel && payload.val === String(value)
  } catch {
    return false
  }
}

// ------------------------------------------------------- login challenges
// The password was right but the browser is one this account has never used.
// This names the half-finished sign-in while the code is answered. It is not
// a session and cannot be used as one: it opens nothing on its own.

const LOGIN_CHALLENGE_SECONDS = 10 * 60

export function signLoginChallenge(userId, channel) {
  return jwt.sign({ sub: String(userId), channel, typ: 'login' }, env.JWT_SECRET, {
    expiresIn: LOGIN_CHALLENGE_SECONDS,
    algorithm: 'HS256',
  })
}

export function verifyLoginChallenge(token) {
  if (!token) return null
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] })
    return payload.typ === 'login' ? payload : null
  } catch {
    return null
  }
}

export const sessionNeedsRenewal = (payload) => Date.now() - payload.iat * 1000 > RENEW_AFTER_MS

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: env.isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  }
}

export function setSessionCookie(res, user) {
  res.cookie(SESSION_COOKIE, signSession(user), sessionCookieOptions())
}

export function clearSessionCookie(res) {
  const { maxAge: _maxAge, ...opts } = sessionCookieOptions()
  res.clearCookie(SESSION_COOKIE, opts)
}

export async function registerUser({ username, email, password }) {
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS)
  let user
  try {
    user = await User.create({
      username,
      usernameLower: username.toLowerCase(),
      email,
      passwordHash,
      balance: env.STARTING_BALANCE,
      passwordChangedAt: new Date(),
    })
  } catch (err) {
    if (err?.code === 11000) {
      const field = Object.keys(err.keyPattern ?? {})[0] === 'email' ? 'email' : 'username'
      throw conflict(
        field === 'email' ? 'EMAIL_TAKEN' : 'USERNAME_TAKEN',
        field === 'email' ? 'An account with this email already exists.' : 'This username is taken.',
      )
    }
    throw err
  }
  if (env.STARTING_BALANCE > 0) {
    await Transaction.create({
      user: user._id,
      type: 'signup_bonus',
      amount: env.STARTING_BALANCE,
      balanceAfter: env.STARTING_BALANCE,
      note: 'Welcome coins',
    })
  }
  return user
}

/**
 * What someone typed into the one "email, phone or username" box.
 *
 * An email is unmistakable. Everything else could be either a number or a
 * name — a username of all digits is allowed — so both are looked for at
 * once rather than guessing which was meant.
 */
export function identityQuery(identifier) {
  const id = String(identifier ?? '').trim().toLowerCase()
  if (id.includes('@')) return { email: id }
  const phone = normalisePhone(id)
  return phone ? { $or: [{ phone }, { usernameLower: id }] } : { usernameLower: id }
}

const lockedError = (until) => {
  const minutes = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60000))
  return new AppError(
    429,
    'ACCOUNT_LOCKED',
    `Too many failed sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
  )
}

/**
 * Verifies credentials. `identifier` may be an email or a username.
 * Returns { user } on success or throws; `failedUser` is attached to the error
 * so the caller can audit which account was targeted.
 */
export async function authenticate({ identifier, password }) {
  const user = await User.findOne(identityQuery(identifier)).select('+passwordHash')

  if (user?.lockUntil && user.lockUntil > new Date()) {
    await bcrypt.compare(password, DUMMY_HASH) // keep timing uniform
    throw lockedError(user.lockUntil)
  }

  const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH)
  if (!user || !ok) {
    if (user) {
      // Atomic counter; locks the account once the limit is reached.
      const updated = await User.findOneAndUpdate({ _id: user._id }, { $inc: { failedLogins: 1 } }, { new: true })
      if (updated.failedLogins >= MAX_FAILED_LOGINS) {
        const until = new Date(Date.now() + LOCK_MINUTES * 60000)
        await User.updateOne({ _id: user._id }, { $set: { lockUntil: until, failedLogins: 0 } })
        const err = lockedError(until)
        err.targetUser = user._id
        err.locked = true
        throw err
      }
    }
    const err = unauthorized('Email/username or password is incorrect.')
    err.targetUser = user?._id
    throw err
  }

  if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.')
  user.failedLogins = 0
  user.lockUntil = null
  user.lastLoginAt = new Date()
  await user.save()
  return user
}

export async function changePassword(userId, { currentPassword, newPassword }) {
  const user = await User.findById(userId).select('+passwordHash')
  if (!user || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
    throw new AppError(400, 'WRONG_PASSWORD', 'Your current password is incorrect.', undefined)
  }
  const problems = passwordProblems(newPassword, user)
  if (problems.length) throw Object.assign(badRequest('WEAK_PASSWORD', problems[0]), { fields: { newPassword: problems[0] } })
  if (await bcrypt.compare(newPassword, user.passwordHash)) {
    throw Object.assign(badRequest('SAME_PASSWORD', 'Choose a password you have not used here.'), {
      fields: { newPassword: 'Choose a password you have not used here.' },
    })
  }
  user.passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS)
  user.passwordChangedAt = new Date()
  user.tokenVersion = (user.tokenVersion ?? 0) + 1 // signs out every other device
  await user.save()
  return user
}

/** Signs the user out everywhere by invalidating every issued session. */
export async function revokeAllSessions(userId) {
  return User.findByIdAndUpdate(userId, { $inc: { tokenVersion: 1 } }, { new: true })
}
