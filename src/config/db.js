import mongoose from 'mongoose'
import { env } from './env.js'
import { logger } from '../utils/logger.js'

mongoose.set('strictQuery', true)

// Collections this app owns. If the database holds anything else, it belongs
// to another application and we refuse to start rather than mix data.
const OWN_COLLECTIONS = new Set(['users', 'gameconfigs', 'gamerounds', 'transactions', 'auditlogs', 'blackjackrounds', 'blackjacktablerounds', 'crashrounds', 'crashchains'])

export async function connectDb(uri = env.MONGODB_URI, dbName = env.MONGODB_DB) {
  // autoIndex off until the safety check passes, so nothing is written first.
  await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 8000, autoIndex: false })
  const db = mongoose.connection.db
  const foreign = (await db.listCollections({}, { nameOnly: true }).toArray())
    .map((c) => c.name)
    .filter((n) => !OWN_COLLECTIONS.has(n) && !n.startsWith('system.'))
  if (foreign.length) {
    await mongoose.disconnect()
    throw new Error(
      `Database "${db.databaseName}" contains collections from another application ` +
        `(${foreign.slice(0, 5).join(', ')}${foreign.length > 5 ? ', …' : ''}). ` +
        'Set MONGODB_DB to a database used only by this game.',
    )
  }
  await Promise.all(Object.values(mongoose.models).map((m) => m.createIndexes()))
  logger.info('mongo.connected', { db: db.databaseName })
  return mongoose.connection
}

export async function disconnectDb() {
  await mongoose.disconnect()
}

/**
 * Runs fn inside a MongoDB transaction when MONGO_TRANSACTIONS=true (replica
 * set required); otherwise runs it directly with no session. Callers pass the
 * session (possibly undefined) to every query.
 */
export async function withOptionalTransaction(fn) {
  if (!env.MONGO_TRANSACTIONS) return fn(undefined)
  const session = await mongoose.startSession()
  try {
    let result
    await session.withTransaction(async () => {
      result = await fn(session)
    })
    return result
  } finally {
    await session.endSession()
  }
}
