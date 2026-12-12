import {
  authenticate,
  changePassword as changePasswordService,
  clearSessionCookie,
  registerUser,
  revokeAllSessions,
  setSessionCookie,
  signSocketTicket,
  socketTicketSeconds,
} from '../services/auth.service.js'
import { audit } from '../services/audit.service.js'

export async function register(req, res) {
  const user = await registerUser(req.valid.body)
  setSessionCookie(res, user)
  await audit(req, 'auth.register', { actor: user._id })
  res.status(201).json({ user: user.toPublic() })
}

export async function login(req, res) {
  try {
    const user = await authenticate(req.valid.body)
    setSessionCookie(res, user)
    await audit(req, 'auth.login', { actor: user._id })
    res.json({ user: user.toPublic() })
  } catch (err) {
    await audit(req, err.locked ? 'auth.account_locked' : 'auth.login_failed', {
      actor: err.targetUser ?? null,
      target: req.valid.body.identifier.slice(0, 254),
      meta: { code: err.code },
    })
    throw err
  }
}

export function logout(_req, res) {
  clearSessionCookie(res)
  res.status(204).end()
}

/**
 * A ticket the browser hands to the socket server so it knows who is
 * connecting. Short-lived on purpose: it is a key to a live connection, not a
 * session, and the page asks for a new one every time it reconnects.
 */
export function socketTicket(req, res) {
  res.json({ ticket: signSocketTicket(req.user), expiresIn: socketTicketSeconds })
}

export function me(req, res) {
  res.json({ user: req.user.toPublic() })
}

export async function changePassword(req, res) {
  const user = await changePasswordService(req.user._id, req.valid.body)
  setSessionCookie(res, user) // keep this device signed in with the new session version
  await audit(req, 'auth.password_changed')
  res.json({ ok: true })
}

export async function logoutAll(req, res) {
  await revokeAllSessions(req.user._id)
  clearSessionCookie(res)
  await audit(req, 'auth.logout_all')
  res.status(204).end()
}
