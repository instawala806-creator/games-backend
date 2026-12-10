import mongoose from 'mongoose'

// One document per game. `settings` holds the game-specific rules (validated
// by that game's schema before saving); `version` increases on every change
// and is stamped on each round so results can always be audited.
const gameConfigSchema = new mongoose.Schema(
  {
    gameId: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    type: { type: String, enum: ['slot', 'roulette', 'blackjack'], required: true },
    enabled: { type: Boolean, default: false },
    status: { type: String, enum: ['available', 'coming-soon', 'maintenance'], default: 'coming-soon' },
    version: { type: Number, default: 1 },
    settings: { type: mongoose.Schema.Types.Mixed, default: {} },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, minimize: false },
)

export const GameConfig = mongoose.model('GameConfig', gameConfigSchema)
