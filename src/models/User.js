import mongoose from 'mongoose'

const freeSpinsSchema = new mongoose.Schema(
  {
    remaining: { type: Number, default: 0, min: 0 },
    bet: { type: Number, default: 0, min: 0 }, // stake locked in when the feature triggered
    totalWin: { type: Number, default: 0, min: 0 }, // won so far in this free-spin session
    awardedTotal: { type: Number, default: 0, min: 0 }, // for the per-session cap
  },
  { _id: false },
)

const userSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, trim: true, minlength: 3, maxlength: 20 },
    usernameLower: { type: String, required: true, unique: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    // Digits with the country code and no plus, e.g. 919918309983. Accounts
    // made before numbers were asked for have none and must keep working,
    // so the uniqueness below covers only the ones that do.
    phone: { type: String, default: null },
    emailVerifiedAt: { type: Date, default: null },
    phoneVerifiedAt: { type: Date, default: null },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, enum: ['user', 'admin'], default: 'user', index: true },
    status: { type: String, enum: ['active', 'suspended'], default: 'active' },
    // Virtual coins, always a whole number, never negative.
    balance: { type: Number, required: true, min: 0, validate: Number.isInteger },
    // Incremented on every balance change; used as an optimistic lock so two
    // concurrent requests can never both spend the same coins.
    spinSeq: { type: Number, default: 0 },
    slotFreeSpins: { type: freeSpinsSchema, default: () => ({}) },
    lastLoginAt: Date,
    // Security: bumping tokenVersion instantly signs out every existing session.
    tokenVersion: { type: Number, default: 0 },
    failedLogins: { type: Number, default: 0 },
    lockUntil: { type: Date, default: null },
    passwordChangedAt: Date,
  },
  { timestamps: true },
)

// One number is one player — but "no number" is not a number, and every
// account without one holds null. A plain sparse index would index those
// nulls and let only one of them exist; this one skips them entirely.
userSchema.index({ phone: 1 }, { unique: true, partialFilterExpression: { phone: { $type: 'string' } } })

userSchema.methods.toPublic = function toPublic() {
  return {
    id: this._id.toString(),
    username: this.username,
    email: this.email,
    emailVerified: !!this.emailVerifiedAt,
    phone: this.phone ?? null,
    phoneVerified: !!this.phoneVerifiedAt,
    role: this.role,
    balance: this.balance,
    createdAt: this.createdAt,
    lastLoginAt: this.lastLoginAt,
    passwordChangedAt: this.passwordChangedAt,
  }
}

export const User = mongoose.model('User', userSchema)
