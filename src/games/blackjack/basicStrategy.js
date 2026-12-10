import { cardValue, handValue } from './engine.js'

// Basic strategy for 4–8 decks, dealer stands on soft 17, double after split.
// Used by the RTP simulation and tests to check the game returns what the
// published rules promise; the game itself never plays for the player.
export function basicStrategy(cards, upCard, actions) {
  const up = cardValue(upCard) // 2..11
  const can = (a) => actions.includes(a)
  const { total, soft } = handValue(cards)

  if (can('split')) {
    const v = cardValue(cards[0])
    const split =
      v === 11 || v === 8 ||
      ((v === 2 || v === 3 || v === 7) && up <= 7) ||
      (v === 4 && (up === 5 || up === 6)) ||
      (v === 6 && up <= 6) ||
      (v === 9 && up !== 7 && up < 10)
    if (split) return 'split'
  }
  if (soft && cards.length >= 2) {
    if (total >= 19) return total === 19 && up === 6 && can('double') ? 'double' : 'stand'
    if (total === 18) {
      if (up <= 6 && can('double')) return 'double'
      return up <= 8 ? 'stand' : 'hit'
    }
    if (total === 17) return up >= 3 && up <= 6 && can('double') ? 'double' : 'hit'
    if (total >= 15) return up >= 4 && up <= 6 && can('double') ? 'double' : 'hit'
    return up >= 5 && up <= 6 && can('double') ? 'double' : 'hit'
  }
  if (total >= 17) return 'stand'
  if (total >= 13) return up <= 6 ? 'stand' : 'hit'
  if (total === 12) return up >= 4 && up <= 6 ? 'stand' : 'hit'
  if (total === 11) return up <= 10 && can('double') ? 'double' : 'hit'
  if (total === 10) return up <= 9 && can('double') ? 'double' : 'hit'
  if (total === 9) return up >= 3 && up <= 6 && can('double') ? 'double' : 'hit'
  return 'hit'
}
