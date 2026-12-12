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

  // ------------------------------------------------------- email and SMS
  // Both are optional. With neither configured the server still runs: codes
  // are written to the log instead of sent, which is what local development
  // wants and what keeps the tests from needing an account anywhere.
  APP_NAME: z.string().default('Nocturne Gold'),
  EMAIL_ENABLED: z.stringbool().default(false),
  USE_BREVO: z.stringbool().default(false),
  BREVO_API_KEY: z.string().default(''),
  BREVO_FROM_EMAIL: z.string().default(''),
  BREVO_FROM_NAME: z.string().default(''),
  APITXT_API_KEY: z.string().default(''),
  // How many code requests one address may make in fifteen minutes. The
  // per-recipient limits in the code service are the real control; this is
  // the blunt one in front of them.
  OTP_RATE_LIMIT: z.coerce.number().int().min(1).max(10_000).default(12),
  // The country code SMS numbers are sent with, and the length a local
  // number has there. India by default, which is what APITxT is set up for.
  SMS_COUNTRY_CODE: z.string().regex(/^[0-9]{1,4}$/).default('91'),
  SMS_NUMBER_LENGTH: z.coerce.number().int().min(6).max(15).default(10),

  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),

  // A sign-in from a browser the account has never used answers a one-time
  // code as well as the password. Known browsers are not asked.
  NEW_DEVICE_OTP: z.stringbool().default(true),

  // --------------------------------------------------------- passkeys
  // WebAuthn is bound to one domain. Left empty these are read from
  // CLIENT_ORIGIN, which is right for every ordinary deployment.
  WEBAUTHN_RP_ID: z.string().default(''),
  WEBAUTHN_ORIGINS: z.string().default(''),
})

const parsed = schema.safeParse(process.env)
if (!parsed.success) {
  const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')
  console.error(`Invalid environment configuration:\n${lines}\nCheck backend/.env`)
  process.exit(1)
}

const list = (value) => value.split(',').map((s) => s.trim()).filter(Boolean)
const clientOrigins = list(parsed.data.CLIENT_ORIGIN)

// Passkeys are tied to a domain, not a URL. The relying-party id is the site's
// hostname; the origins are the full URLs a sign-in may come from. Taking both
// from CLIENT_ORIGIN means one correct setting instead of three.
const webAuthnOrigins = parsed.data.WEBAUTHN_ORIGINS ? list(parsed.data.WEBAUTHN_ORIGINS) : clientOrigins
const rpIdFromOrigin = () => {
  try {
    return new URL(webAuthnOrigins[0] ?? 'http://localhost:5173').hostname
  } catch {
    return 'localhost'
  }
}

export const env = {
  ...parsed.data,
  isProd: parsed.data.NODE_ENV === 'production',
  clientOrigins,
  adminEmails: list(parsed.data.ADMIN_EMAILS).map((s) => s.toLowerCase()),
  // A channel is "on" only when it is switched on and has what it needs;
  // anything short of that logs the code instead of sending it.
  emailOn: parsed.data.EMAIL_ENABLED && parsed.data.USE_BREVO && !!parsed.data.BREVO_API_KEY && !!parsed.data.BREVO_FROM_EMAIL,
  smsOn: !!parsed.data.APITXT_API_KEY,
  webAuthn: {
    rpId: parsed.data.WEBAUTHN_RP_ID || rpIdFromOrigin(),
    rpName: parsed.data.APP_NAME,
    origins: webAuthnOrigins,
  },
}
