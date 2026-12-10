// Vercel entry point: the whole API runs as one serverless function.
// Vercel reuses a warm function between requests, so the database connection
// and app are created once per instance, not once per request.
// Socket.io cannot run here (no long-lived server), so live updates are off;
// the frontend sees `realtime: false` in /api/health and skips the socket.
import { createApp } from '../src/app.js'
import { connectDb } from '../src/config/db.js'
import { ensureDefaultGames } from '../src/services/gameConfig.service.js'
import { logger } from '../src/utils/logger.js'

const app = createApp()
let ready = null

function boot() {
  ready ??= connectDb()
    .then(() => ensureDefaultGames())
    .catch((err) => {
      ready = null // try again on the next request
      throw err
    })
  return ready
}

export default async function handler(req, res) {
  try {
    await boot()
  } catch (err) {
    logger.error('server.start_failed', { message: err.message })
    res.statusCode = 503
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Retry-After', '5')
    return res.end(JSON.stringify({ error: { code: 'UNAVAILABLE', message: 'The game server is starting up. Please try again in a moment.' } }))
  }
  return app(req, res)
}
