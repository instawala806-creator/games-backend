import { Router } from 'express'
import mongoose from 'mongoose'
import { requireAuth } from '../middleware/auth.js'
import { validate } from '../middleware/validate.js'
import { authLimiter, spinLimiter } from '../middleware/rateLimit.js'
import { changePasswordSchema, loginSchema, pageQuery, registerSchema, rouletteSpinSchema, spinSchema, blackjackDealSchema, blackjackActionSchema } from '../validators.js'
import * as auth from '../controllers/auth.controller.js'
import * as games from '../controllers/game.controller.js'
import * as account from '../controllers/account.controller.js'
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

// Account
api.get('/wallet', requireAuth, validate({ query: pageQuery }), account.getWallet)
api.get('/history', requireAuth, validate({ query: pageQuery }), account.getHistory)
