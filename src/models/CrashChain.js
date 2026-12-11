import mongoose from 'mongoose'

/**
 * The secret behind Brass Ascent's provable fairness.
 *
 * One document per chain. `terminalSeed` is the only secret in the game and
 * never leaves the server: every round's seed is derived from it by hashing,
 * and each is published as its round ends. `commitment` is sha256 of the
 * first seed and is published before the first round, which is what stops
 * the house from swapping the chain later.
 *
 * `cursor` is the next round's index. It only ever moves forward, so a
 * restart cannot replay a round that was already shown to players.
 */
const crashChainSchema = new mongoose.Schema(
  {
    gameId: { type: String, required: true, unique: true },
    terminalSeed: { type: String, required: true, select: false },
    length: { type: Number, required: true },
    commitment: { type: String, required: true },
    salt: { type: String, required: true },
    houseEdge: { type: Number, required: true },
    cursor: { type: Number, required: true, default: 0 },
    exhaustedAt: { type: Date, default: null },
  },
  { timestamps: true },
)

export const CrashChain = mongoose.model('CrashChain', crashChainSchema)
