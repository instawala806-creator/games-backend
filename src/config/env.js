import { existsSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { z } from 'zod'

// Load backend/.env no matter how or from where the server is started
// (`node index.js`, npm scripts, a process manager). Variables that are
// already set in the real environment always win, and tests never read it.
const envPath = new URL('../../.env', import.meta.url)
if (process.env.NODE_ENV !== 'test' && existsSync(envPath)) {
  for (const [key, value] of Object.entries(parseEnv(readFileSync(envPath, 'utf8')))) {
    if (process.env[key] === undefined) process.env[key] = value
  }
}

// All configuration comes from environment variables, validated once at boot.
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  MONGODB_URI: z.string().regex(/^mongodb(\+srv)?:\/\//, 'must be a mongodb:// or mongodb+srv:// URI'),
  // The database this app uses. Always applied, so a URI copied from another
  // project can never make the game write into that project's database.
  MONGODB_DB: z.string().regex(/^[A-Za-z0-9_-]{1,63}$/, 'letters, numbers, _ or - only').default('nocturne_gold'),
  // Set to true only when MongoDB runs as a replica set (Atlas, or a local rs).
  MONGO_TRANSACTIONS: z.stringbool().default(false),
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  CLIENT_ORIGIN: z.string().default('http://localhost:5173'),
  STARTING_BALANCE: z.coerce.number().int().min(0).default(10000),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  // Accounts listed here are given the admin role at boot. They still sign
  // in with their own password through the ordinary login: this names who
  // may reach the panel, it never creates an account or sets a password.
  ADMIN_EMAILS: z.string().default(''),
})

const parsed = schema.safeParse(process.env)
if (!parsed.success) {
  const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')
  console.error(`Invalid environment configuration:\n${lines}\nCheck backend/.env`)
  process.exit(1)
}

export const env = {
  ...parsed.data,
  isProd: parsed.data.NODE_ENV === 'production',
  clientOrigins: parsed.data.CLIENT_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean),
  adminEmails: parsed.data.ADMIN_EMAILS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
}
