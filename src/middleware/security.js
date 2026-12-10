// State-changing requests must be JSON. Browsers can't send a cross-site JSON
// POST without a CORS preflight, which our CORS policy rejects, so together
// with SameSite cookies this blocks CSRF.
export function requireJson(req, res, next) {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !req.is('application/json')) {
    return res.status(415).json({ error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Send requests as application/json.' } })
  }
  next()
}

export function requestLogger(logger) {
  return (req, res, next) => {
    const start = process.hrtime.bigint()
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6
      logger.info('http', { method: req.method, path: req.originalUrl, status: res.statusCode, ms: Math.round(ms) })
    })
    next()
  }
}
