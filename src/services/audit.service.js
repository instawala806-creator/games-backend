import { AuditLog } from '../models/AuditLog.js'
import { logger } from '../utils/logger.js'

// Audit writes never break the request that triggered them.
export async function audit(req, action, { actor, target, meta } = {}) {
  try {
    await AuditLog.create({
      actor: actor ?? req.user?._id,
      action,
      target,
      meta,
      ip: req.ip,
      userAgent: req.get('user-agent')?.slice(0, 300),
    })
  } catch (err) {
    logger.error('audit.write_failed', { action, message: err.message })
  }
}
