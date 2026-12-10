import mongoose from 'mongoose'

// An immutable record of one played round, with everything needed to replay
// or audit it (config version, reel stops, balances before and after).
const gameRoundSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    gameId: { type: String, required: true },
    requestId: { type: String, required: true }, // client idempotency key
    configVersion: { type: Number, required: true },
    stake: { type: Number, required: true }, // bet the round was played at
    cost: { type: Number, required: true }, // coins actually deducted (0 on free spins)
    win: { type: Number, required: true },
    isFreeSpin: { type: Boolean, default: false },
    outcome: { type: mongoose.Schema.Types.Mixed, required: true },
    freeSpinsAfter: { type: mongoose.Schema.Types.Mixed },
    balanceBefore: { type: Number, required: true },
    balanceAfter: { type: Number, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false },
)

gameRoundSchema.index({ user: 1, requestId: 1 }, { unique: true })
gameRoundSchema.index({ user: 1, createdAt: -1 })
gameRoundSchema.index({ gameId: 1, createdAt: -1 })

export const GameRound = mongoose.model('GameRound', gameRoundSchema)
