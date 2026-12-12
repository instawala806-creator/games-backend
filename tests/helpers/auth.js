import { expect } from 'vitest'
import request from 'supertest'

/**
 * Signing a test player up the way a browser does: confirm the address
 * beside its field, confirm the number beside its own, then post the form
 * with both notes. With no email or SMS gateway configured the codes come
 * back in the reply, which is what makes this possible — and is the same
 * path local development takes.
 */

let n = 0

export function uniqueIdentity(prefix = 'player') {
  n += 1
  const tag = `${n}${Date.now().toString(36).slice(-4)}`
  return {
    username: `${prefix}_${tag}`.slice(0, 20),
    email: `${prefix}${tag}@example.test`,
    // A 10-digit Indian mobile: 9, then the counter, padded.
    phone: `9${String(900_000_000 + n * 7919 + (Date.now() % 1000)).slice(0, 9)}`,
    password: 'Starlit-Night42',
  }
}

/** Confirms one field and hands back the note the form needs. */
export async function proveField(agent, channel, value) {
  const sent = await agent.post('/api/auth/signup/code').send({ channel, value })
  expect(sent.status, JSON.stringify(sent.body)).toBe(202)
  expect(sent.body.devCode).toMatch(/^\d{6}$/)

  const ok = await agent.post('/api/auth/signup/confirm').send({ channel, value, code: sent.body.devCode })
  expect(ok.status, JSON.stringify(ok.body)).toBe(200)
  return ok.body.proof
}

/** Returns { agent, user, cookie, identity } for a fully verified account. */
export async function signUpPlayer(app, overrides = {}) {
  const identity = { ...uniqueIdentity(overrides.prefix ?? 'player'), ...overrides }
  const agent = overrides.agent ?? request.agent(app)

  const [emailProof, phoneProof] = [
    await proveField(agent, 'email', identity.email),
    await proveField(agent, 'phone', identity.phone),
  ]

  const done = await agent.post('/api/auth/signup').send({
    username: identity.username,
    email: identity.email,
    phone: identity.phone,
    password: identity.password,
    emailProof,
    phoneProof,
    acceptTerms: true,
  })
  expect(done.status, JSON.stringify(done.body)).toBe(201)
  expect(done.body.user).toBeTruthy()

  return {
    agent,
    identity,
    user: done.body.user,
    res: done,
    cookie: cookieOf(done),
  }
}

/** The session cookie as a header value, for socket handshakes. */
export const cookieOf = (res) =>
  (res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ')
