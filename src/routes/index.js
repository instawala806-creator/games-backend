import { Router } from 'express'
import mongoose from 'mongoose'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { validate } from '../middleware/validate.js'
import { authLimiter, otpLimiter, spinLimiter } from '../middleware/rateLimit.js'
import {
  changePasswordSchema,
  loginSchema,
  loginVerifySchema,
  signupCodeSchema,
  signupConfirmSchema,
  signupSchema,
  emailCodeSchema,
  phoneStartSchema,
  phoneConfirmSchema,
  visitorQuery,
  pageQuery,
  rouletteSpinSchema,
  spinSchema,
  blackjackDealSchema,
  blackjackActionSchema, crashRoundsQuery,
  adminUsersQuery,
  adminUserPatch,
  adminAdjustSchema,
  adminGamePatch,
  adminRoundsQuery,
  adminActivityQuery,
  adminIdParam,
  adminGameParam,
} from '../validators.js'
import * as auth from '../controllers/auth.controller.js'
import * as games from '../controllers/game.controller.js'
import * as account from '../controllers/account.controller.js'
import * as admin from '../controllers/admin.controller.js'
import * as pay from '../controllers/payment.controller.js'
import { isRealtimeOn } from '../realtime/index.js'

export const api = Router()

api.get('/health', (_req, res) => {
  res.json({ status: 'ok', db: mongoose.connection.readyState === 1 ? 'up' : 'down', realtime: isRealtimeOn() })
})

// Auth — signing up takes two steps: what was typed is held, two codes go
// out, and the account exists only once both have come back.
// One field at a time: send a code to it, then confirm it. Pressing Verify
// again is the resend, so there is no third endpoint for that.
api.post('/auth/signup/code', otpLimiter, validate({ body: signupCodeSchema }), auth.signupCode)
api.post('/auth/signup/confirm', authLimiter, validate({ body: signupConfirmSchema }), auth.signupConfirm)
api.post('/auth/signup', authLimiter, validate({ body: signupSchema }), auth.signup)

api.post('/auth/login', authLimiter, validate({ body: loginSchema }), auth.login)
api.post('/auth/login/verify', authLimiter, validate({ body: loginVerifySchema }), auth.loginVerify)
api.post('/auth/logout', auth.logout)
// Who is signed in, if anybody. Always answers; a guest is not an error.
api.get('/auth/session', auth.session)
api.get('/auth/me', requireAuth, auth.me)
api.post('/auth/socket-ticket', requireAuth, auth.socketTicket)
api.post('/auth/change-password', authLimiter, requireAuth, validate({ body: changePasswordSchema }), auth.changePassword)
api.post('/auth/logout-all', requireAuth, auth.logoutAll)

// Filling in an account made before an address and a number were asked for.
api.post('/auth/email/start', otpLimiter, requireAuth, auth.verifyEmailStart)
api.post('/auth/email/confirm', authLimiter, requireAuth, validate({ body: emailCodeSchema }), auth.verifyEmailConfirm)
api.post('/auth/phone/start', otpLimiter, requireAuth, validate({ body: phoneStartSchema }), auth.phoneStart)
api.post('/auth/phone/confirm', authLimiter, requireAuth, validate({ body: phoneConfirmSchema }), auth.phoneConfirm)

// Passkeys: the fingerprint, face or screen lock on the player's own device.
api.post('/auth/passkey/login/start', authLimiter, auth.passkeyLoginStart)
api.post('/auth/passkey/login/finish', authLimiter, auth.passkeyLoginFinish)
api.post('/auth/passkey/register/start', requireAuth, auth.passkeyRegisterStart)
api.post('/auth/passkey/register/finish', requireAuth, auth.passkeyRegisterFinish)
api.get('/auth/passkeys', requireAuth, auth.passkeyList)
api.delete('/auth/passkeys/:id', requireAuth, validate({ params: adminIdParam }), auth.passkeyRemove)

// Browsers this account signs in from.
api.get('/auth/devices', requireAuth, validate({ query: visitorQuery }), auth.deviceList)
api.delete('/auth/devices/:id', requireAuth, validate({ params: adminIdParam }), auth.deviceRemove)

// Games
api.get('/games', games.getGames)
api.get('/games/slot/config', games.getSlotConfig)
api.get('/games/slot/session', requireAuth, games.getSlotSession)
api.post('/games/slot/spin', requireAuth, spinLimiter, validate({ body: spinSchema }), games.spinSlot)
api.get('/games/roulette/config', games.getRouletteConfig)
api.get('/games/roulette/session', requireAuth, games.getRouletteSession)
api.post('/games/roulette/spin', requireAuth, spinLimiter, validate({ body: rouletteSpinSchema }), games.spinRoulette)
api.get('/games/blackjack/config', games.getBlackjackConfig)
api.get('/games/blackjack/tables', games.getBlackjackTables)
api.get('/games/blackjack/session', requireAuth, games.getBlackjackSession)
api.post('/games/blackjack/deal', requireAuth, spinLimiter, validate({ body: blackjackDealSchema }), games.dealBlackjackRound)
api.post('/games/blackjack/action', requireAuth, spinLimiter, validate({ body: blackjackActionSchema }), games.blackjackAction)
api.get('/games/crash/config', games.getCrashConfig)
api.get('/games/crash/state', games.getCrashState)
api.get('/games/crash/rounds', validate({ query: crashRoundsQuery }), games.getCrashRounds)
api.get('/games/crash/mine', requireAuth, validate({ query: crashRoundsQuery }), games.getCrashMine)
api.get('/games/crash/top', validate({ query: crashRoundsQuery }), games.getCrashTop)

// Account
api.get('/wallet', requireAuth, validate({ query: pageQuery }), account.getWallet)
api.get('/history', requireAuth, validate({ query: pageQuery }), account.getHistory)

// Payments (disabled)
// api.post('/payments/deposit/order', requireAuth, pay.depositOrder)
// api.post('/payments/deposit/verify', requireAuth, pay.depositVerify)
// api.post('/payments/withdraw', requireAuth, pay.withdrawRequest)
// api.get('/payments', requireAuth, pay.listPayments)

// Admin panel. Every route below is behind a session *and* the admin role,
// checked against the database on each request — so revoking somebody's
// access takes effect at once, not when their cookie happens to expire.
const onlyAdmins = [requireAuth, requireRole('admin')]

api.get('/admin/overview', ...onlyAdmins, admin.getOverview)
api.get('/admin/users', ...onlyAdmins, validate({ query: adminUsersQuery }), admin.getUsers)
api.get('/admin/users/:id', ...onlyAdmins, validate({ params: adminIdParam }), admin.getUser)
api.patch('/admin/users/:id', ...onlyAdmins, validate({ params: adminIdParam, body: adminUserPatch }), admin.patchUser)
api.post('/admin/users/:id/adjust', ...onlyAdmins, validate({ params: adminIdParam, body: adminAdjustSchema }), admin.postAdjust)
api.get('/admin/games', ...onlyAdmins, admin.getGames)
api.patch('/admin/games/:gameId', ...onlyAdmins, validate({ params: adminGameParam, body: adminGamePatch }), admin.patchGame)
api.get('/admin/rounds', ...onlyAdmins, validate({ query: adminRoundsQuery }), admin.getRounds)
api.get('/admin/activity', ...onlyAdmins, validate({ query: adminActivityQuery }), admin.getActivity)
api.get('/admin/withdrawals', ...onlyAdmins, admin.getWithdrawals)
api.post('/admin/withdrawals/:id/resolve', ...onlyAdmins, admin.resolveWithdrawal)
