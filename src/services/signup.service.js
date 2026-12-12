import bcrypt from 'bcryptjs'
import { env } from '../config/env.js'
import { User } from '../models/User.js'
import { Transaction } from '../models/Transaction.js'
import { badRequest, conflict } from '../utils/AppError.js'
import { normalisePhone } from '../security/phone.js'
import { PURPOSE, consumeCode, requestCode } from './verification.service.js'
import { proofTokenSeconds, signProofToken, verifyProofToken } from './auth.service.js'
import { logger } from '../utils/logger.js'

/**
 * Signing up, one field at a time.
 *
 * The address and the number are each confirmed where they are typed, before
 * the account exists: a code goes out, comes back, and the browser is handed
 * a signed note for that one value. The account is created at the end
 * against both notes, so every account on the site has an owner who can
 * actually be reached, and nothing half-finished is ever stored.
 *
 * Confirming a field tells nobody whether it is already in use: a number
 * that belongs to somebody else is refused at the end, with the same words
 * whichever field it was.
 */

const BCRYPT_ROUNDS = 12

const takenError = (field) =>
  conflict(
    field === 'email' ? 'EMAIL_TAKEN' : field === 'phone' ? 'PHONE_TAKEN' : 'USERNAME_TAKEN',
    field === 'email'
      ? 'An account with this email already exists.'
      : field === 'phone'
        ? 'An account with this phone number already exists.'
        : 'This username is taken.',
  )

const badPhone = () =>
  Object.assign(badRequest('BAD_PHONE', 'Enter a valid mobile number.'), {
    fields: { phone: `Enter a valid ${env.SMS_NUMBER_LENGTH}-digit mobile number.` },
  })

/** Nobody may hold two of the same. Checked here and again at the insert. */
async function assertFree({ usernameLower, email, phone }) {
  const clash = await User.findOne({ $or: [{ usernameLower }, { email }, { phone }] }, { usernameLower: 1, email: 1, phone: 1 }).lean()
  if (!clash) return
  if (clash.email === email) throw takenError('email')
  if (clash.phone === phone) throw takenError('phone')
  throw takenError('username')
}

/**
 * What a channel means here: which gateway carries the code, and what the
 * typed value looks like once it is tidied up. A number is normalised first,
 * so the same phone written six ways is one target and one code.
 */
function resolveField(channel, value) {
  if (channel === 'email') return { gateway: 'email', target: String(value).trim().toLowerCase() }
  const normalised = normalisePhone(value)
  if (!normalised) throw badPhone()
  return { gateway: 'sms', target: normalised }
}

/**
 * The Verify button beside a field. Sends a code to that one value.
 * Pressing it again is a resend; the cooldown lives in the code service.
 */
export async function startFieldVerification({ channel, value }) {
  const { gateway, target } = resolveField(channel, value)
  const sent = await requestCode({ channel: gateway, target, purpose: PURPOSE.SIGNUP })
  return { ...sent, channel, value: target }
}

/**
 * The code typed under that field. On the way back comes the note that lets
 * the finished form create the account.
 */
export async function confirmFieldVerification({ channel, value, code }) {
  const { gateway, target } = resolveField(channel, value)
  await consumeCode({ channel: gateway, target, purpose: PURPOSE.SIGNUP, code })
  return {
    channel,
    value: target,
    proof: signProofToken(channel, target),
    expiresIn: proofTokenSeconds,
  }
}

const proofMissing = (field) =>
  Object.assign(badRequest('NOT_VERIFIED', 'Confirm your email address and mobile number first.'), {
    fields: { [field]: 'Confirm this first — press Verify.' },
  })

/**
 * The form, submitted. Both notes must be present and must name the very
 * values being registered, so changing a field after confirming it means
 * confirming it again.
 */
export async function register({ username, email, phone, password, emailProof, phoneProof, visitorId = null }) {
  const address = String(email).trim().toLowerCase()
  const normalised = normalisePhone(phone)
  if (!normalised) throw badPhone()

  if (!verifyProofToken(emailProof, 'email', address)) throw proofMissing('email')
  if (!verifyProofToken(phoneProof, 'phone', normalised)) throw proofMissing('phone')

  const usernameLower = username.trim().toLowerCase()
  await assertFree({ usernameLower, email: address, phone: normalised })

  const now = new Date()
  let user
  try {
    user = await User.create({
      username: username.trim(),
      usernameLower,
      email: address,
      phone: normalised,
      emailVerifiedAt: now,
      phoneVerifiedAt: now,
      passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS),
      balance: env.STARTING_BALANCE,
      passwordChangedAt: now,
    })
  } catch (err) {
    // Two people racing for the same name land here rather than on a 500.
    if (err?.code === 11000) {
      const key = Object.keys(err.keyPattern ?? {})[0]
      throw takenError(key === 'email' ? 'email' : key === 'phone' ? 'phone' : 'username')
    }
    throw err
  }

  if (env.STARTING_BALANCE > 0) {
    await Transaction.create({
      user: user._id,
      type: 'signup_bonus',
      amount: env.STARTING_BALANCE,
      balanceAfter: env.STARTING_BALANCE,
      note: 'Welcome coins',
    })
  }
  logger.info('auth.signup_completed', { user: user._id.toString(), visitor: !!visitorId })
  return user
}

// ------------------------------------- accounts made before this was asked

/**
 * An account that already existed when numbers and confirmations were added
 * can still play; it is only asked, from inside, to fill the gaps. These two
 * are that path — confirming the address on file, and putting a number on an
 * account that has none.
 */
export async function startEmailVerification(user) {
  if (user.emailVerifiedAt) throw badRequest('ALREADY_VERIFIED', 'Your email address is already confirmed.')
  return requestCode({ channel: 'email', target: user.email, purpose: PURPOSE.VERIFY_EMAIL, user: user._id })
}

export async function confirmEmailVerification(user, code) {
  if (user.emailVerifiedAt) throw badRequest('ALREADY_VERIFIED', 'Your email address is already confirmed.')
  await consumeCode({ channel: 'email', target: user.email, purpose: PURPOSE.VERIFY_EMAIL, code })
  user.emailVerifiedAt = new Date()
  await user.save()
  return user
}

export async function startPhoneChange(user, phone) {
  const normalised = normalisePhone(phone)
  if (!normalised) {
    throw Object.assign(badRequest('BAD_PHONE', 'Enter a valid mobile number.'), {
      fields: { phone: `Enter a valid ${env.SMS_NUMBER_LENGTH}-digit mobile number.` },
    })
  }
  if (user.phone === normalised && user.phoneVerifiedAt) throw badRequest('ALREADY_VERIFIED', 'That number is already on your account.')
  const taken = await User.findOne({ phone: normalised, _id: { $ne: user._id } }, { _id: 1 }).lean()
  if (taken) throw takenError('phone')
  return requestCode({ channel: 'sms', target: normalised, purpose: PURPOSE.ADD_PHONE, user: user._id })
}

export async function confirmPhoneChange(user, { phone, code }) {
  const normalised = normalisePhone(phone)
  if (!normalised) throw badRequest('BAD_PHONE', 'Enter a valid mobile number.')
  await consumeCode({ channel: 'sms', target: normalised, purpose: PURPOSE.ADD_PHONE, code })
  const taken = await User.findOne({ phone: normalised, _id: { $ne: user._id } }, { _id: 1 }).lean()
  if (taken) throw takenError('phone')
  user.phone = normalised
  user.phoneVerifiedAt = new Date()
  try {
    await user.save()
  } catch (err) {
    if (err?.code === 11000) throw takenError('phone')
    throw err
  }
  return user
}


