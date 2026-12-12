import { User } from '../models/User.js'
import { SESSION_COOKIE, sessionNeedsRenewal, setSessionCookie, verifySession, verifySocketTicket } from '../services/auth.service.js'
import { AppError, forbidden, unauthorized } from '../utils/AppError.js'

/** Resolves the signed-in user from a session token, or null. Shared with Socket.io. */
export async function userFromToken(token) {
  const payload = verifySession(token)
  if (!payload?.sub) return { user: null, payload: null }
  const user = await User.findById(payload.sub)
  // A changed password or "sign out everywhere" bumps tokenVersion.
  if (!user || (payload.tv ?? 0) !== (user.tokenVersion ?? 0)) return { user: null, payload }
  return { user, payload }
}

/**
 * Resolves the user behind a short-lived socket ticket, or null. Same checks
 * as a session: the account must still exist and the token version must match,
 * so "sign out everywhere" closes live connections too.
 */
export async function userFromSocketTicket(ticket) {
  const payload = verifySocketTicket(ticket)
  if (!payload?.sub) return { user: null, payload: null }
  const user = await User.findById(payload.sub)
  if (!user || (payload.tv ?? 0) !== (user.tokenVersion ?? 0)) return { user: null, payload }
  return { user, payload }
}

// Verifies the session cookie and loads the user fresh from the database, so a
// suspended account, changed role or revoked session takes effect immediately.
export async function requireAuth(req, res, next) {
  const { user, payload } = await userFromToken(req.cookies?.[SESSION_COOKIE])
  if (!user) throw unauthorized(payload ? 'Your session has ended. Please sign in again.' : undefined)
  if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.')
  if (sessionNeedsRenewal(payload)) setSessionCookie(res, user) // sliding session
  req.user = user
  next()
}

export const requireRole = (...roles) => (req, _res, next) => {
  if (!req.user || !roles.includes(req.user.role)) throw forbidden()
  next()
}
