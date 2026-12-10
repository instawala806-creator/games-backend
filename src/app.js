import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import cookieParser from 'cookie-parser'
import { env } from './config/env.js'
import { api } from './routes/index.js'
import { apiLimiter } from './middleware/rateLimit.js'
import { requireJson, requestLogger } from './middleware/security.js'
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js'
import { logger } from './utils/logger.js'

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  if (env.TRUST_PROXY) app.set('trust proxy', env.TRUST_PROXY)

  app.use(helmet())
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || env.clientOrigins.includes(origin)),
      credentials: true,
    }),
  )
  app.use(requestLogger(logger))
  app.use(express.json({ limit: '20kb' }))
  app.use(cookieParser())

  app.use('/api', apiLimiter, requireJson, api)

  app.use(notFoundHandler)
  app.use(errorHandler)
  return app
}
