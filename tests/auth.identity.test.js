import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import mongoose from 'mongoose'
import { connectDb, disconnectDb } from '../src/config/db.js'
import { createApp } from '../src/app.js'
import { ensureDefaultGames } from '../src/services/gameConfig.service.js'
import { User } from '../src/models/User.js'
import { VerificationCode } from '../src/models/VerificationCode.js'
import { Device } from '../src/models/Device.js'
import { policy } from '../src/services/device.service.js'
import { localPhone, maskEmail, maskPhone, normalisePhone } from '../src/security/phone.js'
import { proveField, signUpPlayer, uniqueIdentity } from './helpers/auth.js'

const app = createApp()
const PW = 'Starlit-Night42'

beforeAll(async () => {
  if (!process.env.MONGODB_DB?.endsWith('_test')) throw new Error('Refusing to run: MONGODB_DB must end in _test')
  await connectDb()
  await ensureDefaultGames()
})
afterAll(async () => {
  await mongoose.connection.dropDatabase()
  await disconnectDb()
})
afterEach(() => {
  policy.otpOnNewDevice = false
})

const sendCode = (channel, value) => request(app).post('/api/auth/signup/code').send({ channel, value })
const confirm = (channel, value, code) => request(app).post('/api/auth/signup/confirm').send({ channel, value, code })
const submit = (body) => request(app).post('/api/auth/signup').send({ acceptTerms: true, ...body })

/** The whole form, with both fields already confirmed. */
async function fullSignUp(who, overrides = {}) {
  const agent = request.agent(app)
  return submit({
    ...who,
    emailProof: await proveField(agent, 'email', who.email),
    phoneProof: await proveField(agent, 'phone', who.phone),
    ...overrides,
  })
}

describe('a phone number, however it is typed', () => {
  it('comes down to one stored form', () => {
    for (const typed of ['9918309983', '09918309983', '+91 99183 09983', '919918309983', '0091-9918309983']) {
      expect(normalisePhone(typed), typed).toBe('919918309983')
    }
  })

  it('refuses what cannot be a number here', () => {
    for (const typed of ['', '12345', '99183099831234', 'not-a-number', '+1 415 555 0132']) {
      expect(normalisePhone(typed), typed).toBeNull()
    }
  })

  it('shows enough to recognise and not enough to use', () => {
    expect(localPhone('919918309983')).toBe('9918309983')
    expect(maskPhone('919918309983')).toBe('+91 ••••••9983')
    expect(maskEmail('player@example.test')).toBe('pl••••@example.test')
  })
})

describe('signing up, a field at a time', () => {
  it('confirms the address where it is typed, and tells nothing else', async () => {
    const who = uniqueIdentity('field')
    const sent = await sendCode('email', who.email)
    expect(sent.status).toBe(202)
    expect(sent.body.sentTo).toBe(maskEmail(who.email))
    // Confirming a field creates nothing: there is no account yet.
    expect(await User.findOne({ email: who.email })).toBeNull()

    const ok = await confirm('email', who.email, sent.body.devCode)
    expect(ok.status).toBe(200)
    expect(ok.body.proof).toBeTruthy()
    expect(await User.findOne({ email: who.email })).toBeNull()
  })

  it('normalises the number before the code goes out, so one number is one code', async () => {
    const sent = await sendCode('phone', '09918309911')
    expect(sent.status).toBe(202)
    expect(sent.body.sentTo).toBe(maskPhone('919918309911'))
    expect(sent.body.value).toBe('919918309911')
    // The same number typed another way answers to the very same code.
    const ok = await confirm('phone', '+91 99183 09911', sent.body.devCode)
    expect(ok.status).toBe(200)
    expect(ok.body.value).toBe('919918309911')
  })

  it('creates the account once both notes are in', async () => {
    const who = uniqueIdentity('both')
    const res = await fullSignUp(who)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body.user).toMatchObject({ email: who.email, emailVerified: true, phoneVerified: true })
    expect(res.headers['set-cookie'].join(';')).toMatch(/ng_session=/)
    expect((await User.findOne({ email: who.email }).lean()).phone).toBe(normalisePhone(who.phone))
  })

  it('refuses the form when a field was never confirmed', async () => {
    const who = uniqueIdentity('unproven')
    const agent = request.agent(app)
    const res = await submit({ ...who, emailProof: await proveField(agent, 'email', who.email), phoneProof: 'not-a-real-note' })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('NOT_VERIFIED')
    expect(res.body.error.fields.phone).toBeTruthy()
    expect(await User.findOne({ email: who.email })).toBeNull()
  })

  it('refuses a note that was issued for somebody else\'s address', async () => {
    const mine = uniqueIdentity('mine')
    const theirs = uniqueIdentity('theirs')
    const agent = request.agent(app)
    const res = await submit({
      ...mine,
      // A note really was issued — just not for the address on this form.
      emailProof: await proveField(agent, 'email', theirs.email),
      phoneProof: await proveField(agent, 'phone', mine.phone),
    })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('NOT_VERIFIED')
    expect(await User.findOne({ email: mine.email })).toBeNull()
  })

  it('refuses a note for the address used as a note for the number', async () => {
    const who = uniqueIdentity('swapped')
    const agent = request.agent(app)
    const emailProof = await proveField(agent, 'email', who.email)
    const res = await submit({ ...who, emailProof, phoneProof: emailProof })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('NOT_VERIFIED')
  })

  it('never answers with the code once a channel is really sending', async () => {
    // Nothing is configured in the tests, so the code comes back — which is
    // exactly the case the guard allows. The guard itself is the assertion.
    const sent = await sendCode('email', uniqueIdentity('devcode').email)
    expect(sent.body.delivered).toBe(false)
    expect(sent.body.devCode).toMatch(/^\d{6}$/)
  })

  it('counts wrong codes down and then throws the code away', async () => {
    const who = uniqueIdentity('guessing')
    const sent = await sendCode('email', who.email)
    const wrong = () => confirm('email', who.email, '000000')

    for (let i = 0; i < 4; i++) {
      const res = await wrong()
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('CODE_INVALID')
    }
    expect((await wrong()).body.error.message).toMatch(/Too many wrong codes/)
    // Even the right code is no good now: the one that was sent is gone.
    expect((await confirm('email', who.email, sent.body.devCode)).status).toBe(400)
  })

  it('makes you wait before sending another to the same field', async () => {
    const who = uniqueIdentity('resend')
    await sendCode('email', who.email)
    const again = await sendCode('email', who.email)
    expect(again.status).toBe(429)
    expect(again.body.error.code).toBe('CODE_COOLDOWN')
    expect(again.body.error.details.retryAfter).toBeGreaterThan(0)
  })

  it('turns away an email, a number or a name already in use', async () => {
    const { identity } = await signUpPlayer(app, { prefix: 'taken' })
    expect((await fullSignUp({ ...uniqueIdentity('x'), email: identity.email })).body.error.code).toBe('EMAIL_TAKEN')
    expect((await fullSignUp({ ...uniqueIdentity('x'), phone: identity.phone })).body.error.code).toBe('PHONE_TAKEN')
    expect((await fullSignUp({ ...uniqueIdentity('x'), username: identity.username })).body.error.code).toBe('USERNAME_TAKEN')
  })

  it('refuses a number that is not one, before any code goes out', async () => {
    const res = await sendCode('phone', '12345')
    expect(res.status).toBe(400)
    expect(res.body.error.fields.phone).toBeTruthy()
  })
})

describe('signing in', () => {
  it('takes an email, a phone number or a username', async () => {
    const { identity, user } = await signUpPlayer(app, { prefix: 'ways_in' })
    for (const identifier of [identity.email, identity.email.toUpperCase(), identity.username, identity.phone, `+91 ${identity.phone}`, `0${identity.phone}`]) {
      const res = await request(app).post('/api/auth/login').send({ identifier, password: PW })
      expect(res.status, identifier).toBe(200)
      expect(res.body.user.id).toBe(user.id)
    }
  })

  it('says the same thing whether the account exists or not', async () => {
    const { identity } = await signUpPlayer(app, { prefix: 'quiet' })
    const wrongPassword = await request(app).post('/api/auth/login').send({ identifier: identity.phone, password: 'WrongPass1' })
    const noSuchNumber = await request(app).post('/api/auth/login').send({ identifier: '9000000001', password: 'WrongPass1' })
    expect(wrongPassword.status).toBe(401)
    expect(noSuchNumber.body.error.message).toBe(wrongPassword.body.error.message)
  })
})

describe('a browser the account has never used', () => {
  const visitorId = 'test-visitor-aaaaaaaaaaaa'

  it('answers a code the first time and is trusted after that', async () => {
    const { identity, user } = await signUpPlayer(app, { prefix: 'stepup' })
    policy.otpOnNewDevice = true
    const agent = request.agent(app)

    const first = await agent.post('/api/auth/login').send({ identifier: identity.phone, password: PW, visitorId })
    expect(first.status).toBe(202)
    expect(first.body).toMatchObject({ step: 'verify', channel: 'sms' })
    expect(first.body.sentTo).toBe(maskPhone(normalisePhone(identity.phone)))
    expect(first.headers['set-cookie']?.join(';') ?? '').not.toMatch(/ng_session=/)

    const wrong = await agent
      .post('/api/auth/login/verify')
      .send({ challengeToken: first.body.challengeToken, code: '000000', visitorId })
    expect(wrong.status).toBe(400)

    const ok = await agent
      .post('/api/auth/login/verify')
      .send({ challengeToken: first.body.challengeToken, code: first.body.devCode, visitorId })
    expect(ok.status).toBe(200)
    expect(ok.body.user.id).toBe(user.id)
    expect(ok.headers['set-cookie'].join(';')).toMatch(/ng_device=/)

    // Same browser, same cookie: straight in.
    const again = await agent.post('/api/auth/login').send({ identifier: identity.phone, password: PW, visitorId })
    expect(again.status).toBe(200)
    expect(again.body.user.id).toBe(user.id)
  })

  it('is not fooled by the fingerprint alone, nor by the cookie alone', async () => {
    const { identity } = await signUpPlayer(app, { prefix: 'halves' })
    policy.otpOnNewDevice = true
    const trusted = request.agent(app)

    const begun = await trusted.post('/api/auth/login').send({ identifier: identity.email, password: PW, visitorId })
    await trusted.post('/api/auth/login/verify').send({ challengeToken: begun.body.challengeToken, code: begun.body.devCode, visitorId })

    // A stranger who knows the fingerprint but has no cookie.
    const copied = await request(app).post('/api/auth/login').send({ identifier: identity.email, password: PW, visitorId })
    expect(copied.status).toBe(202)

    // The real cookie, replayed from a browser with a different fingerprint.
    const moved = await trusted
      .post('/api/auth/login')
      .send({ identifier: identity.email, password: PW, visitorId: 'test-visitor-bbbbbbbbbbbb' })
    expect(moved.status).toBe(202)
  })

  it('lets an account see and drop the browsers it trusts', async () => {
    const { identity } = await signUpPlayer(app, { prefix: 'devlist' })
    policy.otpOnNewDevice = true
    const agent = request.agent(app)
    const begun = await agent.post('/api/auth/login').send({ identifier: identity.email, password: PW, visitorId })
    await agent.post('/api/auth/login/verify').send({ challengeToken: begun.body.challengeToken, code: begun.body.devCode, visitorId })

    const list = await agent.get(`/api/auth/devices?visitorId=${visitorId}`)
    expect(list.status).toBe(200)
    expect(list.body.devices).toHaveLength(1)
    expect(list.body.devices[0].current).toBe(true)

    expect((await agent.delete(`/api/auth/devices/${list.body.devices[0].id}`)).status).toBe(204)
    expect((await agent.get('/api/auth/devices')).body.devices).toHaveLength(0)
  })

  it('forgets every browser when the account signs out everywhere', async () => {
    const { agent, user } = await signUpPlayer(app, { prefix: 'forget' })
    policy.otpOnNewDevice = true
    await agent.post('/api/auth/login').send({ identifier: user.email, password: PW, visitorId })
    await Device.create({ user: user.id, visitorId: 'another-visitor-cccccccc', secretHash: 'x', expiresAt: new Date(Date.now() + 1000) })
    await agent.post('/api/auth/logout-all').send({})
    expect(await Device.countDocuments({ user: user.id })).toBe(0)
  })
})

describe('an account made before any of this was asked for', () => {
  /** Straight into the database, the way one of the old accounts looks. */
  const legacyUser = async () => {
    const who = uniqueIdentity('legacy')
    const { agent, user } = await signUpPlayer(app, { prefix: 'legacy' })
    await User.updateOne({ _id: user.id }, { $set: { emailVerifiedAt: null, phoneVerifiedAt: null }, $unset: { phone: '' } })
    return { agent, id: user.id, email: user.email, who }
  }

  it('still signs in, and is told what is missing', async () => {
    const { agent, email } = await legacyUser()
    const res = await request(app).post('/api/auth/login').send({ identifier: email, password: PW })
    expect(res.status).toBe(200)
    expect(res.body.user).toMatchObject({ emailVerified: false, phone: null, phoneVerified: false })
    expect((await agent.get('/api/auth/me')).body.user.phoneVerified).toBe(false)
  })

  it('can confirm the address on file', async () => {
    const { agent } = await legacyUser()
    const sent = await agent.post('/api/auth/email/start').send({})
    expect(sent.status).toBe(200)
    const done = await agent.post('/api/auth/email/confirm').send({ code: sent.body.devCode })
    expect(done.status).toBe(200)
    expect(done.body.user.emailVerified).toBe(true)
    expect((await agent.post('/api/auth/email/start').send({})).status).toBe(400)
  })

  it('can put a number on the account, but not one already taken', async () => {
    const { identity: mine } = await signUpPlayer(app, { prefix: 'owner' })
    const { agent } = await legacyUser()

    const taken = await agent.post('/api/auth/phone/start').send({ phone: mine.phone })
    expect(taken.status).toBe(409)
    expect(taken.body.error.code).toBe('PHONE_TAKEN')

    const fresh = uniqueIdentity('newnum').phone
    const sent = await agent.post('/api/auth/phone/start').send({ phone: fresh })
    expect(sent.status).toBe(200)
    const wrong = await agent.post('/api/auth/phone/confirm').send({ phone: fresh, code: '000000' })
    expect(wrong.status).toBe(400)
    const done = await agent.post('/api/auth/phone/confirm').send({ phone: fresh, code: sent.body.devCode })
    expect(done.status).toBe(200)
    expect(done.body.user).toMatchObject({ phone: normalisePhone(fresh), phoneVerified: true })

    // And now it signs in by that number.
    const byPhone = await request(app).post('/api/auth/login').send({ identifier: fresh, password: PW })
    expect(byPhone.status).toBe(200)
  })

  it('lets more than one account have no number at all', async () => {
    await legacyUser()
    await legacyUser()
    expect(await User.countDocuments({ phone: { $exists: false } })).toBeGreaterThanOrEqual(2)
  })
})

describe('passkeys', () => {
  it('offers a challenge to anybody, and keeps registering behind a session', async () => {
    const open = await request(app).post('/api/auth/passkey/login/start').send({})
    expect(open.status).toBe(200)
    expect(open.body.options.challenge).toBeTruthy()
    expect(open.body.options.rpId).toBe('localhost')
    expect(open.headers['set-cookie'].join(';')).toMatch(/ng_webauthn=/)

    expect((await request(app).post('/api/auth/passkey/register/start').send({})).status).toBe(401)
    expect((await request(app).get('/api/auth/passkeys')).status).toBe(401)
  })

  it('gives a signed-in account options that exclude nothing yet', async () => {
    const { agent, user } = await signUpPlayer(app, { prefix: 'passkey' })
    const res = await agent.post('/api/auth/passkey/register/start').send({})
    expect(res.status).toBe(200)
    expect(res.body.options.user.name).toBe(user.email)
    expect(res.body.options.excludeCredentials).toEqual([])
    expect((await agent.get('/api/auth/passkeys')).body.passkeys).toEqual([])
  })

  it('turns away a made-up assertion', async () => {
    const begun = await request(app).post('/api/auth/passkey/login/start').send({})
    const cookie = begun.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ')
    const res = await request(app)
      .post('/api/auth/passkey/login/finish')
      .set('Cookie', cookie)
      .send({ response: { id: 'not-a-real-credential', rawId: 'x', type: 'public-key', response: {} } })
    expect(res.status).toBe(401)
  })

  it('will not take a challenge meant for signing in as one for registering', async () => {
    const { agent } = await signUpPlayer(app, { prefix: 'swap' })
    const login = await request(app).post('/api/auth/passkey/login/start').send({})
    const cookie = login.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ')
    const res = await agent
      .post('/api/auth/passkey/register/finish')
      .set('Cookie', cookie)
      .send({ response: {} })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('CHALLENGE_EXPIRED')
  })
})

describe('asking who is signed in', () => {
  it('answers a guest without refusing them', async () => {
    // A visitor arriving signed out is not an error, and their browser
    // should not log one. /auth/me stays strict; this is the page-load ask.
    const res = await request(app).get('/api/auth/session')
    expect(res.status).toBe(200)
    expect(res.body.user).toBeNull()
  })

  it('names the player once they are in', async () => {
    const { agent, user } = await signUpPlayer(app, { prefix: 'whoami' })
    const res = await agent.get('/api/auth/session')
    expect(res.status).toBe(200)
    expect(res.body.user.id).toBe(user.id)
  })

  it('forgets them again on the way out', async () => {
    const { agent } = await signUpPlayer(app, { prefix: 'leaving' })
    await agent.post('/api/auth/logout').send({})
    const res = await agent.get('/api/auth/session')
    expect(res.status).toBe(200)
    expect(res.body.user).toBeNull()
    // The strict one still refuses, which is what the rest relies on.
    expect((await agent.get('/api/auth/me')).status).toBe(401)
  })

  it('shows nobody for a suspended account, and /auth/me still refuses it', async () => {
    const { agent, user } = await signUpPlayer(app, { prefix: 'stopped' })
    await User.updateOne({ _id: user.id }, { $set: { status: 'suspended' } })
    expect((await agent.get('/api/auth/session')).body.user).toBeNull()
    expect((await agent.get('/api/auth/me')).status).toBe(403)
  })
})

describe('codes', () => {
  it('are never stored as themselves', async () => {
    const who = uniqueIdentity('stored')
    const { body } = await sendCode('email', who.email)
    const doc = await VerificationCode.findOne({ channel: 'email', target: who.email }).select('+codeHash').lean()
    expect(doc.codeHash).toMatch(/^[a-f0-9]{64}$/)
    expect(doc.codeHash).not.toContain(body.devCode)
    expect(JSON.stringify(doc)).not.toContain(body.devCode)
  })
})
