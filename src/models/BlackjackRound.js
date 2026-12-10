import mongoose from 'mongoose'

// A blackjack round in progress (and, once settled, its full record). The
// shoe and the dealer's hole card live only here, on the server; the client
// only ever sees publicView(). `seq` increases with every accepted action so
// a double-click or a replayed request can never act twice.
const blackjackRoundSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    gameId: { type: String, required: true },
    requestId: { type: String, required: true }, // idempotency key of the deal
    configVersion: { type: Number, required: true },
    rules: { type: mongoose.Schema.Types.Mixed, required: true }, // rules in force when dealt
    status: { type: String, enum: ['active', 'settled'], required: true },
    seq: { type: Number, default: 0 },
    lastRequestId: String, // idempotency key of the last accepted action
    state: { type: mongoose.Schema.Types.Mixed, required: true },
    actions: [{ _id: false, action: String, at: Date }],
    gameRound: { type: mongoose.Schema.Types.ObjectId, ref: 'GameRound' },
    settledAt: Date,
  },
  { timestamps: true, minimize: false },
)

blackjackRoundSchema.index({ user: 1, requestId: 1 }, { unique: true })
// At most one unfinished round per player.
blackjackRoundSchema.index({ user: 1 }, { unique: true, partialFilterExpression: { status: 'active' }, name: 'one_active_round' })
blackjackRoundSchema.index({ user: 1, createdAt: -1 })

export const BlackjackRound = mongoose.model('BlackjackRound', blackjackRoundSchema)
