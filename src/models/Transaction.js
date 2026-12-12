import mongoose from 'mongoose'

// Append-only coin ledger. Every balance change writes one entry, so a user's
// balance can always be reconciled against the sum of their transactions.
const transactionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['signup_bonus', 'bet', 'win', 'refund', 'admin_adjust', 'deposit', 'withdrawal'], required: true },
    amount: { type: Number, required: true }, // signed: negative for bets
    balanceAfter: { type: Number, required: true },
    gameId: String,
    round: { type: mongoose.Schema.Types.ObjectId, ref: 'GameRound' },
    note: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

transactionSchema.index({ user: 1, createdAt: -1 })

export const Transaction = mongoose.model('Transaction', transactionSchema)
