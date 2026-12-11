import http from 'node:http'
import { env } from './src/config/env.js'
import { connectDb, disconnectDb } from './src/config/db.js'
import { createApp } from './src/app.js'
import { ensureDefaultGames } from './src/services/gameConfig.service.js'
import { closeRealtime, initRealtime } from './src/realtime/index.js'
import { logger } from './src/utils/logger.js'
import { startLiveTables } from './src/services/blackjackLive.service.js'
import { startCrash } from './src/services/crash.service.js'
import { syncAdminsFromEnv } from './src/services/admin.service.js'

async function main() {
  await connectDb()
  await ensureDefaultGames()
  const promoted = await syncAdminsFromEnv(env.adminEmails)
  if (promoted.length) logger.info('admin.promoted', { count: promoted.length })
  const server = http.createServer(createApp())
  const io = initRealtime(server)
  const stopLiveTables = await startLiveTables(io)
  const stopCrash = await startCrash(io)
  server.listen(env.PORT, () => {
    logger.info('server.listening', { port: env.PORT, env: env.NODE_ENV })
  })

  const shutdown = async (signal) => {
    logger.info('server.shutdown', { signal })
    stopLiveTables()
    await stopCrash() // voids any round in the air and refunds its stakes
    await closeRealtime()
    server.close(async () => {
      await disconnectDb()
      process.exit(0)
    })
    setTimeout(() => process.exit(1), 10_000).unref()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  logger.error('server.start_failed', { message: err.message })
  process.exit(1)
})
