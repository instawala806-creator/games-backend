import { env } from '../config/env.js'

/**
 * Phone numbers, stored one way and one way only.
 *
 * Everything is kept as digits with the country code in front and no plus —
 * 919918309983 — so a number typed as "99183 09983", "+91 9918309983" or
 * "09918309983" is the same account either way. Two people must never be able
 * to register what is really one number.
 */

const digitsOf = (value) => String(value ?? '').replace(/\D+/g, '')

/**
 * Normalises what someone typed, or returns null when it cannot be a number
 * for the configured country. Only the country the site is set up for is
 * accepted: guessing at others silently creates numbers nobody can be sent to.
 */
export function normalisePhone(input, { country = env.SMS_COUNTRY_CODE, length = env.SMS_NUMBER_LENGTH } = {}) {
  let digits = digitsOf(input)
  if (!digits) return null

  // 00 91 … — the other way of writing a plus.
  if (digits.startsWith('00')) digits = digits.slice(2)
  // Already carries the country code.
  if (digits.length === country.length + length && digits.startsWith(country)) return digits
  // A trunk zero in front of a local number.
  if (digits.length === length + 1 && digits.startsWith('0')) digits = digits.slice(1)
  if (digits.length === length) return `${country}${digits}`
  return null
}

/** The local part, for showing a number back to the person who owns it. */
export function localPhone(phone, country = env.SMS_COUNTRY_CODE) {
  const digits = digitsOf(phone)
  return digits.startsWith(country) ? digits.slice(country.length) : digits
}

/** 919918309983 -> "+91 ••••• •9983". Safe to log and to show on a page. */
export function maskPhone(phone, country = env.SMS_COUNTRY_CODE) {
  const local = localPhone(phone, country)
  if (local.length < 4) return `+${country} ${'•'.repeat(local.length)}`
  return `+${country} ${'•'.repeat(local.length - 4)}${local.slice(-4)}`
}

/** "player@example.com" -> "pl•••@example.com". */
export function maskEmail(email = '') {
  const [name = '', domain = ''] = String(email).split('@')
  if (!domain) return '•••'
  const head = name.slice(0, Math.min(2, name.length))
  return `${head}${'•'.repeat(Math.max(1, name.length - head.length))}@${domain}`
}
