import { userFromToken } from '../middleware/auth.js'
import {
  authenticate,
  changePassword as changePasswordService,
  clearSessionCookie,
  revokeAllSessions,
  setSessionCookie,
  SESSION_COOKIE,
  signLoginChallenge,
  signSocketTicket,
  socketTicketSeconds,
  verifyLoginChallenge,
} from '../services/auth.service.js'
import {
  confirmEmailVerification,
  confirmFieldVerification,
  confirmPhoneChange,
  register,
  startEmailVerification,
  startFieldVerification,
  startPhoneChange,
} from '../services/signup.service.js'
import { PURPOSE, consumeCode, requestCode } from '../services/verification.service.js'
import * as devices from '../services/device.service.js'
import * as passkeys from '../services/passkey.service.js'
import { User } from '../models/User.js'
import { AppError, unauthorized } from '../utils/AppError.js'
import { audit } from '../services/audit.service.js'

// Everything that gets somebody into an account, and everything that proves
// the account is theirs: sign-up with each field confirmed where it is
// typed, sign-in by email, phone or username, passkeys, and the codes that
// back all three.

const visitorOf = (req) => devices.cleanVisitorId(req.valid?.body?.visitorId ?? req.body?.visitorId)

/**
 * The last step of every way in. One place sets the session, remembers the
 * browser and answers with the account, so no route can forget one of them.
 */
async function completeLogin(req, res, user, { event = 'auth.login', status = 200 } = {}) {
  setSessionCookie(res, user)
  const { secret } = await devices.remember(user._id, {
    visitorId: visitorOf(req),
    secret: req.cookies?.[devices.DEVICE_COOKIE],
    userAgent: req.get('user-agent') ?? '',
    ip: req.ip ?? '',
  })
  if (secret) res.cookie(devices.DEVICE_COOKIE, secret, devices.deviceCookieOptions())
  user.lastLoginAt = new Date()
  await user.save()
  await audit(req, event, { actor: user._id })
  return res.status(status).json({ user: user.toPublic() })
}

// -------------------------------------------------------------- signing up

export async function signupCode(req, res) {
  res.status(202).json(await startFieldVerification(req.valid.body))
}

export async function signupConfirm(req, res) {
  res.json(await confirmFieldVerification(req.valid.body))
}

export async function signup(req, res) {
  const user = await register({ ...req.valid.body, visitorId: visitorOf(req) })
  return completeLogin(req, res, user, { event: 'auth.register', status: 201 })
}

// -------------------------------------------------------------- signing in

export async function login(req, res) {
  let user
  try {
    user = await authenticate(req.valid.body)
  } catch (err) {
    await audit(req, err.locked ? 'auth.account_locked' : 'auth.login_failed', {
      actor: err.targetUser ?? null,
      target: req.valid.body.identifier.slice(0, 254),
      meta: { code: err.code },
    })
    throw err
  }

  // A browser this account has used before signs in on the password alone.
  // One it has never seen answers a code as well — which is the whole point
  // of knowing the device, and the only thing a stolen password runs into.
  const known = await devices.recognise(user._id, {
    visitorId: visitorOf(req),
    secret: req.cookies?.[devices.DEVICE_COOKIE],
  })
  const channel = user.phoneVerifiedAt ? 'sms' : user.emailVerifiedAt ? 'email' : null
  if (!known && devices.policy.otpOnNewDevice && channel) {
    const target = channel === 'sms' ? user.phone : user.email
    const sent = await requestCode({ channel, target, purpose: PURPOSE.LOGIN, user: user._id, allowExisting: true })
    await audit(req, 'auth.login_step_up', { actor: user._id, meta: { channel } })
    return res.status(202).json({ step: 'verify', challengeToken: signLoginChallenge(user._id, channel), ...sent })
  }

  return completeLogin(req, res, user)
}

/** The code that a sign-in from a new browser asked for. */
export async function loginVerify(req, res) {
  const { challengeToken, code } = req.valid.body
  const payload = verifyLoginChallenge(challengeToken)
  if (!payload?.sub) throw unauthorized('That sign-in has timed out. Please start again.')

  const user = await User.findById(payload.sub)
  if (!user) throw unauthorized('That sign-in has timed out. Please start again.')
  if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.')

  const target = payload.channel === 'sms' ? user.phone : user.email
  await consumeCode({ channel: payload.channel, target, purpose: PURPOSE.LOGIN, code })
  return completeLogin(req, res, user)
}

// ------------------------------------------------------------------ session

export function logout(_req, res) {
  clearSessionCookie(res)
  res.status(204).end()
}

export function me(req, res) {
  res.json({ user: req.user.toPublic() })
}

/**
 * Who is signed in, if anybody — the question every page load asks before
 * it knows whether to draw a Sign in link or an account. Nobody signed in
 * is a perfectly good answer, so it is a 200 with no user, not a refusal:
 * a guest arriving at the site is not an error, and should not be logged
 * as one in their console. `me` stays the strict one, for the account
 * itself, and still refuses a visitor and a suspended account.
 */
export async function session(req, res) {
  const { user } = await userFromToken(req.cookies?.[SESSION_COOKIE])
  res.json({ user: user && user.status === 'active' ? user.toPublic() : null })
}

/**
 * A ticket the browser hands to the socket server so it knows who is
 * connecting. Short-lived on purpose: it is a key to a live connection, not a
 * session, and the page asks for a new one every time it reconnects.
 */
export function socketTicket(req, res) {
  res.json({ ticket: signSocketTicket(req.user), expiresIn: socketTicketSeconds })
}

export async function changePassword(req, res) {
  const user = await changePasswordService(req.user._id, req.valid.body)
  setSessionCookie(res, user) // keep this device signed in with the new session version
  await audit(req, 'auth.password_changed')
  res.json({ ok: true })
}

export async function logoutAll(req, res) {
  await revokeAllSessions(req.user._id)
  await devices.forgetAll(req.user._id)
  clearSessionCookie(res)
  res.clearCookie(devices.DEVICE_COOKIE, { ...devices.deviceCookieOptions(), maxAge: undefined })
  await audit(req, 'auth.logout_all')
  res.status(204).end()
}

// ------------------------------------- filling in an older account's gaps

export async function verifyEmailStart(req, res) {
  res.json(await startEmailVerification(req.user))
}

export async function verifyEmailConfirm(req, res) {
  const user = await confirmEmailVerification(req.user, req.valid.body.code)
  await audit(req, 'auth.email_verified')
  res.json({ user: user.toPublic() })
}

export async function phoneStart(req, res) {
  const sent = await startPhoneChange(req.user, req.valid.body.phone)
  res.json(sent)
}

export async function phoneConfirm(req, res) {
  const user = await confirmPhoneChange(req.user, req.valid.body)
  await audit(req, 'auth.phone_verified')
  res.json({ user: user.toPublic() })
}

// ----------------------------------------------------------------- passkeys

export async function passkeyRegisterStart(req, res) {
  const { options, challengeToken } = await passkeys.beginRegistration(req.user)
  res.cookie(passkeys.WEBAUTHN_COOKIE, challengeToken, passkeys.challengeCookieOptions())
  res.json({ options })
}

export async function passkeyRegisterFinish(req, res) {
  const passkey = await passkeys.finishRegistration(req.user, {
    response: req.body?.response,
    challengeToken: req.cookies?.[passkeys.WEBAUTHN_COOKIE],
    label: req.body?.label,
  })
  res.clearCookie(passkeys.WEBAUTHN_COOKIE, { ...passkeys.challengeCookieOptions(), maxAge: undefined })
  await audit(req, 'auth.passkey_added')
  res.status(201).json({ passkey })
}

export async function passkeyLoginStart(req, res) {
  const { options, challengeToken } = await passkeys.beginLogin()
  res.cookie(passkeys.WEBAUTHN_COOKIE, challengeToken, passkeys.challengeCookieOptions())
  res.json({ options })
}

export async function passkeyLoginFinish(req, res) {
  const user = await passkeys.finishLogin({
    response: req.body?.response,
    challengeToken: req.cookies?.[passkeys.WEBAUTHN_COOKIE],
  })
  res.clearCookie(passkeys.WEBAUTHN_COOKIE, { ...passkeys.challengeCookieOptions(), maxAge: undefined })
  return completeLogin(req, res, user, { event: 'auth.login_passkey' })
}

export async function passkeyList(req, res) {
  res.json({ passkeys: await passkeys.listPasskeys(req.user._id) })
}

export async function passkeyRemove(req, res) {
  await passkeys.removePasskey(req.user._id, req.valid.params.id)
  await audit(req, 'auth.passkey_removed')
  res.status(204).end()
}

// ------------------------------------------------------------------ devices

export async function deviceList(req, res) {
  res.json({ devices: await devices.listDevices(req.user._id, req.valid?.query?.visitorId ?? null) })
}

export async function deviceRemove(req, res) {
  await devices.removeDevice(req.user._id, req.valid.params.id)
  await audit(req, 'auth.device_removed')
  res.status(204).end()
}
