import mongoose from 'mongoose'

// One player's stake in one round. `debited` is what actually left their
// balance, so an interrupted round can be refunded exactly.
const crashBetSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    username: { type: String, required: true },
    slot: { type: Number, required: true, min: 0 },
    stake: { type: Number, required: true, min: 0 },
    debited: { type: Number, required: true, min: 0 },
    autoCashOut: { type: Number, default: null }, // hundredths, null = manual only
    cashedAt: { type: Number, default: null }, // hundredths the bet left at
    auto: { type: Boolean, default: false }, // left by auto cash-out, not a tap
    payout: { type: Number, default: 0 },
    settled: { type: Boolean, default: false },
  },
  { _id: false },
)

/**
 * One round of Brass Ascent, written before the climb starts and closed when
 * it busts. The seed is stored from the first moment but is only ever shown
 * to players once the round is over.
 */
const crashRoundSchema = new mongoose.Schema(
  {
    gameId: { type: String, required: true },
    roundNo: { type: Number, required: true }, // index into the seed chain
    configVersion: { type: Number, required: true },
    seed: { type: String, required: true },
    hash: { type: String, required: true }, // sha256(seed): the next round's "previous"
    // Which committed chain this round came from. Rounds either side of a
    // change of chain do not hash into one another, and a player checking
    // the run needs to be able to see where one chain ended.
    commitment: { type: String, default: null },
    crashPoint: { type: Number, required: true }, // hundredths
    status: { type: String, enum: ['betting', 'running', 'settled', 'void'], default: 'betting', index: true },
    bets: { type: [crashBetSchema], default: [] },
    startedAt: { type: Date, default: null },
    crashedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false },
)

crashRoundSchema.index({ gameId: 1, roundNo: -1 }, { unique: true })
crashRoundSchema.index({ 'bets.user': 1, createdAt: -1 })

export const CrashRound = mongoose.model('CrashRound', crashRoundSchema)
