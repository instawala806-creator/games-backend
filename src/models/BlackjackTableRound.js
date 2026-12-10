import mongoose from 'mongoose'

// One round at a live blackjack table. Created when betting closes, before
// any coins are taken, so if the server stops mid-round every player's
// stake can be found and refunded on the next start (status "void").
const blackjackTableRoundSchema = new mongoose.Schema(
  {
    gameId: { type: String, required: true },
    tableId: { type: String, required: true },
    configVersion: { type: Number, required: true },
    status: { type: String, enum: ['active', 'settled', 'void'], required: true },
    players: [
      {
        _id: false,
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        seat: { type: Number, required: true },
        debited: { type: Number, default: 0 },
        credited: { type: Number, default: 0 },
        settled: { type: Boolean, default: false },
      },
    ],
    dealer: [String],
    settledAt: Date,
  },
  { timestamps: true },
)

blackjackTableRoundSchema.index({ status: 1 })
blackjackTableRoundSchema.index({ tableId: 1, createdAt: -1 })

export const BlackjackTableRound = mongoose.model('BlackjackTableRound', blackjackTableRoundSchema)
