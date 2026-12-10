import mongoose from 'mongoose'

// Security-relevant events (sign-ups, sign-ins, failures, admin actions).
const auditLogSchema = new mongoose.Schema(
  {
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    action: { type: String, required: true },
    target: String,
    meta: mongoose.Schema.Types.Mixed,
    ip: String,
    userAgent: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

auditLogSchema.index({ createdAt: -1 })
auditLogSchema.index({ actor: 1, createdAt: -1 })

export const AuditLog = mongoose.model('AuditLog', auditLogSchema)
