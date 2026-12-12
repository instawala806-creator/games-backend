import { Router } from 'express'
import mongoose from 'mongoose'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { validate } from '../middleware/validate.js'
import { authLimiter, spinLimiter } from '../middleware/rateLimit.js'
import {
  changePasswordSchema,
  loginSchema,
  pageQuery,
  registerSchema,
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
import { isRealtimeOn } from '../realtime/index.js'

export const api = Router()

api.get('/health', (_req, res) => {
  res.json({ status: 'ok', db: mongoose.connection.readyState === 1 ? 'up' : 'down', realtime: isRealtimeOn() })
})

// Auth
api.post('/auth/register', authLimiter, validate({ body: registerSchema }), auth.register)
api.post('/auth/login', authLimiter, validate({ body: loginSchema }), auth.login)
api.post('/auth/logout', auth.logout)
api.get('/auth/me', requireAuth, auth.me)
api.post('/auth/socket-ticket', requireAuth, auth.socketTicket)
api.post('/auth/change-password', authLimiter, requireAuth, validate({ body: changePasswordSchema }), auth.changePassword)
api.post('/auth/logout-all', requireAuth, auth.logoutAll)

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
