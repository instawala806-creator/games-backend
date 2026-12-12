import { Server } from 'socket.io'
import { env } from '../config/env.js'
import { SESSION_COOKIE } from '../services/auth.service.js'
import { userFromSocketTicket, userFromToken } from '../middleware/auth.js'
import { logger } from '../utils/logger.js'

// Real-time layer. Services call the emit helpers; when Socket.io isn't
// running (unit tests, scripts) they are harmless no-ops.
let io = null
const RECENT_LIMIT = 20
const recentWins = []
let onlineTimer = null

function parseCookies(header = '') {
  const out = {}
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i > 0) {
      const key = part.slice(0, i).trim()
      try {
        out[key] = decodeURIComponent(part.slice(i + 1).trim())
      } catch {
        /* ignore malformed cookie */
      }
    }
  }
  return out
}

/** True when Socket.io is running (long-lived server), false on serverless. */
export const isRealtimeOn = () => io !== null

export function initRealtime(httpServer) {
  io = new Server(httpServer, {
    path: '/socket.io',
    serveClient: false,
    cors: { origin: env.clientOrigins, credentials: true },
    maxHttpBufferSize: 1e4, // clients only listen; nothing large is ever sent up
  })

  // Who is on the other end. Two ways in, because the socket server is not
  // always on the same origin as the site:
  //   1. a short-lived ticket the page fetched from the API over its own
  //      origin — the only way that works when the two are split (Vercel in
  //      front of Render), since the cookie never travels to another site;
  //   2. the session cookie, for same-origin setups and local development.
  // Neither one working is not an error: guests may watch the public feed.
  io.use(async (socket, next) => {
    try {
      const ticket = socket.handshake.auth?.token
      let user = null
      if (typeof ticket === 'string' && ticket) ({ user } = await userFromSocketTicket(ticket))
      if (!user) {
        const token = parseCookies(socket.handshake.headers.cookie)[SESSION_COOKIE]
        ;({ user } = await userFromToken(token))
      }
      if (user && user.status === 'active') socket.data.userId = user._id.toString()
    } catch (err) {
      // A database hiccup while identifying someone must not shut the room.
      logger.error('realtime.identify_failed', { message: err.message })
    }
    next()
  })

  io.on('connection', (socket) => {
    if (socket.data.userId) socket.join(`user:${socket.data.userId}`)
    // The page needs to know whether this connection is signed in: a socket
    // that came up as a guest cannot bet, and saying so beats a refusal at
    // the moment the player presses the button.
    socket.emit('session', { signedIn: !!socket.data.userId })
    socket.emit('wins:recent', recentWins)
    socket.emit('online', io.engine.clientsCount)
    broadcastOnlineSoon()
    socket.on('disconnect', broadcastOnlineSoon)
  })

  logger.info('realtime.ready')
  return io
}

// Debounced so a burst of connects sends one update.
function broadcastOnlineSoon() {
  if (onlineTimer) return
  onlineTimer = setTimeout(() => {
    onlineTimer = null
    io?.emit('online', io.engine.clientsCount)
  }, 1000)
  onlineTimer.unref?.()
}

/** Pushes a user's new balance to every tab/device they have open. */
export function emitBalance(userId, balance) {
  io?.to(`user:${userId}`).emit('balance', { balance, at: Date.now() })
}

/** Shows a win in everyone's live feed. Only a masked name is shared. */
export function publishWin({ username, gameId, gameName, win, stake }) {
  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    player: maskName(username),
    gameId,
    gameName,
    win,
    multiplier: Math.round((win / stake) * 10) / 10,
    at: new Date().toISOString(),
  }
  recentWins.unshift(item)
  if (recentWins.length > RECENT_LIMIT) recentWins.length = RECENT_LIMIT
  io?.emit('win', item)
}

export function maskName(name = '') {
  if (name.length <= 3) return `${name.slice(0, 1)}***`
  return `${name.slice(0, 2)}***${name.slice(-1)}`
}

export async function closeRealtime() {
  if (!io) return
  await new Promise((r) => io.close(() => r()))
  io = null
  recentWins.length = 0
}
