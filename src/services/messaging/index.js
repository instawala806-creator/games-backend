import { env } from '../../config/env.js'
import { logger } from '../../utils/logger.js'
import { maskEmail, maskPhone } from '../../security/phone.js'

/**
 * Getting a code to a person — by email through Brevo, by SMS through APITxT.
 *
 * Both are optional. With a channel switched off the code is written to the
 * log instead of being sent, which is what local development and the test
 * suite want, and means a missing API key is a quiet inconvenience rather
 * than a sign-up nobody can finish. `delivered` tells the caller which it
 * was, so the page can say "check your email" or "it is in the server log".
 *
 * Nothing here ever logs the code itself when it really was sent, and the
 * address or number is always masked.
 */

const TIMEOUT_MS = 10_000

async function postJson(url, { headers, body }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    /* some gateways answer in plain text */
  }
  return { ok: res.ok, status: res.status, data, text }
}

// ------------------------------------------------------------------- email

/** Sends one transactional email through Brevo. Returns { delivered }. */
export async function sendEmail({ to, subject, text, html }) {
  if (!env.emailOn) {
    logger.info('mail.skipped', { to: maskEmail(to), subject, reason: 'email not configured' })
    return { delivered: false, reason: 'not_configured' }
  }
  const { ok, status, data, text: raw } = await postJson('https://api.brevo.com/v3/smtp/email', {
    headers: { 'api-key': env.BREVO_API_KEY },
    body: {
      sender: { email: env.BREVO_FROM_EMAIL, name: env.BREVO_FROM_NAME || env.APP_NAME },
      to: [{ email: to }],
      subject,
      textContent: text,
      ...(html ? { htmlContent: html } : {}),
    },
  })
  if (!ok) {
    logger.error('mail.failed', { to: maskEmail(to), status, message: data?.message ?? raw?.slice(0, 200) })
    throw new Error(data?.message ?? `Brevo refused the message (HTTP ${status}).`)
  }
  logger.info('mail.sent', { to: maskEmail(to), subject })
  return { delivered: true }
}

// --------------------------------------------------------------------- SMS

/**
 * Sends one OTP through APITxT. The code is generated here, not by the
 * gateway, so the server is the only thing that knows what it should be.
 */
export async function sendOtpSms({ phone, code }) {
  if (!env.smsOn) {
    logger.info('sms.skipped', { to: maskPhone(phone), reason: 'APITXT_API_KEY not set' })
    return { delivered: false, reason: 'not_configured' }
  }
  // The gateway wants the number without its country code, and the country
  // as a separate field.
  const local = phone.startsWith(env.SMS_COUNTRY_CODE) ? phone.slice(env.SMS_COUNTRY_CODE.length) : phone
  const body = new URLSearchParams({
    authkey: env.APITXT_API_KEY,
    mobile: local,
    otp: code,
    channel: 'sms',
    country: env.SMS_COUNTRY_CODE,
  })

  let res
  try {
    res = await fetch('https://apitxt.com/api/sendOTP', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    logger.error('sms.failed', { to: maskPhone(phone), message: err.message })
    throw new Error('The SMS gateway did not answer. Please try again in a moment.')
  }

  const raw = await res.text()
  let data = null
  try {
    data = raw ? JSON.parse(raw) : null
  } catch {
    /* APITxT answers in plain text when something is wrong */
  }
  const okStatus = String(data?.status ?? '').toLowerCase()
  if (!res.ok || (data && okStatus && okStatus !== 'success')) {
    logger.error('sms.failed', { to: maskPhone(phone), status: res.status, message: data?.message ?? raw?.slice(0, 200) })
    throw new Error(data?.message ?? 'The SMS could not be sent. Please try again.')
  }
  logger.info('sms.sent', { to: maskPhone(phone) })
  return { delivered: true }
}
