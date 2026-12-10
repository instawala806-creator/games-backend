// Minimal structured logger: one JSON line per event (easy to ship to any log tool).
function write(level, event, data) {
  if (process.env.NODE_ENV === 'test' && level !== 'error') return
  const line = JSON.stringify({ t: new Date().toISOString(), level, event, ...data })
  if (level === 'error') console.error(line)
  else console.log(line)
}

export const logger = {
  info: (event, data = {}) => write('info', event, data),
  warn: (event, data = {}) => write('warn', event, data),
  error: (event, data = {}) => write('error', event, data),
}
