import http from 'node:http'
import { env } from './src/config/env.js'
import { connectDb, disconnectDb } from './src/config/db.js'
import { createApp } from './src/app.js'
import { ensureDefaultGames } from './src/services/gameConfig.service.js'
import { closeRealtime, initRealtime } from './src/realtime/index.js'
import { logger } from './src/utils/logger.js'

async function main() {
  await connectDb()
  await ensureDefaultGames()
  const server = http.createServer(createApp())
  initRealtime(server)
  server.listen(env.PORT, () => {
    logger.info('server.listening', { port: env.PORT, env: env.NODE_ENV })
  })

  const shutdown = async (signal) => {
    logger.info('server.shutdown', { signal })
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
