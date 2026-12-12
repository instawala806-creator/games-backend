import mongoose from 'mongoose'

/**
 * A passkey: the thing behind "sign in with your fingerprint".
 *
 * The private key never leaves the phone or laptop that made it — the sensor
 * unlocks it there, and the device signs a challenge this server sent. All
 * that is kept here is the public half, which proves a signature and cannot
 * be used to make one. A stolen copy of this collection signs nobody in.
 *
 * `counter` is the authenticator's own use count. A signature that arrives
 * with a count no higher than the last one is a replay, and is refused.
 */
const passkeySchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    credentialId: { type: String, required: true, unique: true }, // base64url
    publicKey: { type: String, required: true }, // base64url COSE key
    counter: { type: Number, required: true, default: 0 },
    transports: { type: [String], default: [] },
    deviceType: { type: String, default: 'singleDevice' },
    backedUp: { type: Boolean, default: false },
    label: { type: String, default: 'Passkey' },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true },
)

export const Passkey = mongoose.model('Passkey', passkeySchema)
