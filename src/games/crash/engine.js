import { createHash, createHmac, randomBytes } from 'node:crypto'

/**
 * Brass Ascent — the maths behind the climb.
 *
 * Every number here is derived, never rolled at the moment it is needed, so a
 * round's result exists before anyone can bet on it and can be checked
 * afterwards by anybody.
 *
 * Provably fair, the way bustabit does it:
 *
 *   1. Before the first round the server rolls one secret, `seed[N]`, and
 *      hashes it back down to `seed[0]`:  seed[i] = sha256(seed[i + 1]).
 *   2. `seed[0]` is published. It commits the server to the whole chain: it
 *      cannot find another chain ending in the same value.
 *   3. Rounds are played in order 1, 2, 3 …, and each round's seed is
 *      revealed when the round ends.
 *   4. A player checks two things: sha256(thisSeed) equals the seed revealed
 *      last round, and the crash point really is crashPointFrom(thisSeed).
 *
 * The chain runs forwards through the hash, so the server would have to break
 * sha256 to change a result after committing — and it cannot look ahead and
 * pick a kind round either, because the chain is fixed before play starts.
 *
 * Multipliers are integer hundredths everywhere (247 means 2.47×). Floats
 * never decide who gets paid.
 */

export const ONE = 100 // 1.00× in hundredths

// ---------------------------------------------------------------- the chain

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

/**
 * Builds a hash chain of `length` seeds, playable from index 0 upwards.
 * `commitment` is sha256 of the first seed and is published before play.
 */
export function buildSeedChain(length, terminalSeed = randomBytes(32).toString('hex')) {
  if (!Number.isInteger(length) || length < 1) throw new Error('Chain length must be a positive integer.')
  const chain = new Array(length)
  chain[length - 1] = terminalSeed
  for (let i = length - 2; i >= 0; i--) chain[i] = sha256(chain[i + 1])
  return { chain, commitment: sha256(chain[0]) }
}

/** True when `seed` is the round that comes straight after `previousSeed`. */
export function verifyChainLink(seed, previousSeed) {
  return sha256(seed) === previousSeed
}

// ----------------------------------------------------------- the crash point

/**
 * The multiplier a round busts at, in hundredths.
 *
 * With u uniform in [0, 1) and e = 1 - houseEdge, the point is
 *
 *     crash = floor(100 · e / (1 − u)) / 100,   never below 1.00×
 *
 * so P(crash ≥ x) = e / x for every x ≥ 1. Cash out at any multiplier you
 * like and the return is the same: x · e / x = e. That is the house edge,
 * and it is the only edge — there is no second thumb on the scale.
 *
 * u is read from 52 bits of HMAC-SHA256(salt, seed), the most a double can
 * hold exactly, so every machine computes the same number.
 */
export function crashPointFrom(seed, salt, houseEdge) {
  if (!(houseEdge >= 0 && houseEdge < 1)) throw new Error('House edge must be in [0, 1).')
  const hmac = createHmac('sha256', salt).update(seed).digest('hex')
  const u = Number.parseInt(hmac.slice(0, 13), 16) / 2 ** 52 // [0, 1)
  const point = Math.floor((ONE * (1 - houseEdge)) / (1 - u))
  return Math.max(ONE, point)
}

// -------------------------------------------------------------- the climb

/**
 * Where the multiplier stands `elapsedMs` into a round: an exponential climb
 * at `growthRate` e-folds per second, rounded down so it never overstates.
 */
export function multiplierAt(elapsedMs, growthRate) {
  if (elapsedMs <= 0) return ONE
  return Math.max(ONE, Math.floor(ONE * Math.exp((growthRate * elapsedMs) / 1000)))
}

/** The first instant the climb shows `multiplier`. Inverse of multiplierAt. */
export function timeForMultiplier(multiplier, growthRate) {
  if (multiplier <= ONE) return 0
  return Math.ceil((1000 * Math.log(multiplier / ONE)) / growthRate)
}

/** How long a round lasts, from take-off to bust. */
export const roundDurationMs = (crashPoint, growthRate) => timeForMultiplier(crashPoint, growthRate)

// ---------------------------------------------------------------- payouts

/**
 * What a stake returns when it leaves at `multiplier`, capped so one round
 * can never pay out more than the house allows.
 */
export function payoutFor(stake, multiplier, maxProfit) {
  const gross = Math.floor((stake * multiplier) / ONE)
  return Math.min(gross, stake + maxProfit)
}

/** 247 -> "2.47" — the one place multipliers become text. */
export const formatMultiplier = (hundredths) => (hundredths / ONE).toFixed(2)

// ------------------------------------------------------------ verification

/**
 * Re-derives a round from its revealed seed. This is exactly what the
 * client-side verifier runs, so the two can never drift apart.
 */
export function verifyRound({ seed, previousSeed, salt, houseEdge, crashPoint }) {
  const derived = crashPointFrom(seed, salt, houseEdge)
  return {
    derived,
    crashMatches: derived === crashPoint,
    chainMatches: previousSeed == null ? null : verifyChainLink(seed, previousSeed),
    hash: sha256(seed),
  }
}

export { sha256 }
