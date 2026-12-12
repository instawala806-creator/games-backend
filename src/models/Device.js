import mongoose from 'mongoose'

/**
 * A browser this account has signed in from before.
 *
 * `visitorId` is what FingerprintJS computes in the browser. It is useful and
 * it is not a secret: it can be read, copied and replayed, so on its own it
 * proves nothing. What makes a device trusted is `secretHash` — the hash of a
 * long random value this server issued and set as a cookie on that browser —
 * and the fingerprint is the second half of the pair: both must match, so a
 * stolen cookie on a different browser is refused and a copied fingerprint
 * without the cookie is refused too.
 *
 * Keeping the fingerprint also answers a question no cookie can: how many
 * accounts are being played from one machine.
 */
const deviceSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    visitorId: { type: String, required: true, index: true },
    secretHash: { type: String, required: true, select: false },
    label: { type: String, default: 'This device' },
    userAgent: { type: String, default: '' },
    lastIp: { type: String, default: '' },
    lastSeenAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
)

deviceSchema.index({ user: 1, visitorId: 1 }, { unique: true })
deviceSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export const Device = mongoose.model('Device', deviceSchema)
