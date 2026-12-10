import { randomInt } from 'node:crypto'

// Cryptographically secure integer in [0, max). Used for every game outcome.
export function secureRandomInt(max) {
  return randomInt(max)
}
