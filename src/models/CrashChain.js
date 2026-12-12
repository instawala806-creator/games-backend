import mongoose from 'mongoose'

/**
 * A chain that has been played to its end. Its secret is kept — every round
 * it produced has already been revealed, so there is nothing left to hide —
 * and keeping it is what lets a player check an old round long after the
 * table has moved on to the next chain.
 */
const retiredChainSchema = new mongoose.Schema(
  {
    generation: { type: Number, required: true },
    commitment: { type: String, required: true },
    terminalSeed: { type: String, required: true },
    length: { type: Number, required: true },
    salt: { type: String, required: true },
    houseEdge: { type: Number, required: true },
    startRoundNo: { type: Number, required: true },
    retiredAt: { type: Date, default: Date.now },
  },
  { _id: false },
)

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
 *
 * A chain is finite. When the last seed is used the table commits to a fresh
 * one — a new `generation`, a new commitment published before its first
 * round — and the one it replaces moves into `retired`, secret and all, so
 * every round ever played stays checkable. `startRoundNo` is where the
 * current chain's numbering begins, which keeps round numbers running
 * forward across a change of chain instead of starting again at zero.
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
    generation: { type: Number, required: true, default: 1 },
    startRoundNo: { type: Number, required: true, default: 0 },
    retired: { type: [retiredChainSchema], default: [], select: false },
    exhaustedAt: { type: Date, default: null },
  },
  { timestamps: true },
)

export const CrashChain = mongoose.model('CrashChain', crashChainSchema)
