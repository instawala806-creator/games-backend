import mongoose from 'mongoose'

/**
 * One code sent to one address or phone number, for one purpose.
 *
 * The code itself is never stored: only a hash of it, the same way a password
 * is held, so a copy of the database is not a book of live codes. A document
 * carries its own limits — how many guesses are left, how many times it has
 * been sent again, and when it dies — because every one of those is a way in
 * if it is left to the caller to remember.
 */
const verificationCodeSchema = new mongoose.Schema(
  {
    channel: { type: String, enum: ['email', 'sms'], required: true },
    // Lower-cased email, or a phone number as digits with its country code.
    target: { type: String, required: true },
    purpose: { type: String, required: true },
    codeHash: { type: String, required: true, select: false },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    attempts: { type: Number, default: 0 },
    sendCount: { type: Number, default: 1 },
    lastSentAt: { type: Date, default: Date.now },
    consumedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
)

// One live code per target and purpose: asking again replaces the last one.
verificationCodeSchema.index({ channel: 1, target: 1, purpose: 1 }, { unique: true })
// Mongo clears them out once they are well past use, codes and all.
verificationCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 3600 })

export const VerificationCode = mongoose.model('VerificationCode', verificationCodeSchema)
