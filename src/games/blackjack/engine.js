// Twenty-One Noir: the blackjack rules engine. Pure functions only: every
// random draw comes from the `rng` passed in (a CSPRNG on the server), and
// every money amount is a whole number of coins.
//
// Cards are integers 0..51: rank = c % 13 (0 = Ace, 1..9 = 2..10, 10 = J,
// 11 = Q, 12 = K) and suit = floor(c / 13) (0 spades, 1 hearts, 2 diamonds,
// 3 clubs). A shoe holds `decks` copies of each card.

export const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']
export const SUITS = ['S', 'H', 'D', 'C']

export const rankOf = (c) => c % 13
export const suitOf = (c) => Math.floor(c / 13)
const isRed = (c) => suitOf(c) === 1 || suitOf(c) === 2
export const cardName = (c) => RANKS[rankOf(c)] + SUITS[suitOf(c)]

/** Blackjack value of one card: Ace 11 (reduced to 1 in handValue), faces 10. */
export function cardValue(c) {
  const r = rankOf(c)
  return r === 0 ? 11 : Math.min(r + 1, 10)
}

/** Best total of a hand, and whether an Ace still counts as 11 ("soft"). */
export function handValue(cards) {
  let total = 0
  let aces = 0
  for (const c of cards) {
    const v = cardValue(c)
    if (v === 11) aces++
    total += v
  }
  while (total > 21 && aces) {
    total -= 10
    aces--
  }
  return { total, soft: aces > 0 }
}

export const isNatural = (cards) => cards.length === 2 && handValue(cards).total === 21

/** A freshly shuffled shoe (Fisher–Yates with the injected RNG). */
export function buildShoe(decks, rng) {
  const shoe = []
  for (let d = 0; d < decks; d++) for (let c = 0; c < 52; c++) shoe.push(c)
  for (let i = shoe.length - 1; i > 0; i--) {
    const j = rng(i + 1)
    ;[shoe[i], shoe[j]] = [shoe[j], shoe[i]]
  }
  return shoe
}

// ---------------------------------------------------------------- side bets

/** Perfect Pairs on the player's first two cards. */
export function perfectPairs(a, b, pays) {
  if (rankOf(a) !== rankOf(b)) return null
  if (suitOf(a) === suitOf(b)) return { kind: 'perfect', pays: pays.perfect }
  if (isRed(a) === isRed(b)) return { kind: 'coloured', pays: pays.coloured }
  return { kind: 'mixed', pays: pays.mixed }
}

/** 21+3: the player's two cards plus the dealer's up card as a poker hand. */
export function twentyOnePlusThree(cards, pays) {
  const ranks = cards.map(rankOf).sort((x, y) => x - y)
  const flush = cards.every((c) => suitOf(c) === suitOf(cards[0]))
  const trips = ranks[0] === ranks[2]
  const run = ranks[1] === ranks[0] + 1 && ranks[2] === ranks[1] + 1
  const straight = run || (ranks[0] === 0 && ranks[1] === 11 && ranks[2] === 12) // Q-K-A
  if (trips && flush) return { kind: 'suitedTrips', pays: pays.suitedTrips }
  if (straight && flush) return { kind: 'straightFlush', pays: pays.straightFlush }
  if (trips) return { kind: 'trips', pays: pays.trips }
  if (straight) return { kind: 'straight', pays: pays.straight }
  if (flush) return { kind: 'flush', pays: pays.flush }
  return null
}

// ------------------------------------------------------------- hand rules
// Shared by the solo game and the live multi-seat tables. A "play" is one
// seat's hands: { hands: [...], active }.

const tenOrAce = (c) => cardValue(c) >= 10
const illegal = () => Object.assign(new Error('That move is not available right now.'), { code: 'ILLEGAL_ACTION' })

export function makeHand(cards, bet, { fromSplit = false, splitAces = false } = {}) {
  return { cards, bet, doubled: false, fromSplit, splitAces, done: false, outcome: null, payout: 0 }
}

export function canSplitHand(h, handCount, rules) {
  if (h.cards.length !== 2 || handCount >= rules.maxHands) return false
  const [a, b] = h.cards
  const same = rules.splitByValue ? cardValue(a) === cardValue(b) : rankOf(a) === rankOf(b)
  if (!same) return false
  if (rankOf(a) === 0 && h.fromSplit && !rules.resplitAces) return false
  return true
}

export function canDoubleHand(h, rules) {
  if (h.cards.length !== 2 || h.doubled) return false
  if (h.splitAces && !rules.hitSplitAces) return false
  if (h.fromSplit && !rules.doubleAfterSplit) return false
  return true
}

/** Moves allowed on a hand: hit, stand, double, split. */
export function handActions(h, handCount, rules) {
  const out = []
  if (!(h.splitAces && !rules.hitSplitAces)) out.push('hit')
  out.push('stand')
  if (canDoubleHand(h, rules)) out.push('double')
  if (canSplitHand(h, handCount, rules)) out.push('split')
  return out
}

/**
 * Gets a play's active hand ready (its second card after a split) and skips
 * hands that are finished. Returns true once every hand is done.
 */
export function prepareHands(play, rules, draw) {
  while (play.active < play.hands.length) {
    const h = play.hands[play.active]
    if (h.cards.length === 1) h.cards.push(draw())
    if (h.splitAces && !rules.hitSplitAces && !canSplitHand(h, play.hands.length, rules)) h.done = true
    if (handValue(h.cards).total >= 21) h.done = true
    if (!h.done) return false
    play.active++
  }
  return true
}

/** Plays hit / stand / double / split on the active hand. Returns the coins it costs. */
export function playHand(play, action, rules, draw) {
  const h = play.hands[play.active]
  if (!h || !handActions(h, play.hands.length, rules).includes(action)) throw illegal()
  if (action === 'hit') {
    h.cards.push(draw())
    if (handValue(h.cards).total >= 21) h.done = true
    return 0
  }
  if (action === 'stand') {
    h.done = true
    return 0
  }
  const cost = h.bet
  if (action === 'double') {
    h.bet += cost
    h.doubled = true
    h.cards.push(draw())
    h.done = true
    return cost
  }
  // split
  const aces = rankOf(h.cards[0]) === 0
  const second = h.cards.pop()
  h.fromSplit = true
  h.splitAces = aces
  play.hands.splice(play.active + 1, 0, makeHand([second], cost, { fromSplit: true, splitAces: aces }))
  return cost
}

export function dealerMustHit(cards, rules) {
  const { total, soft } = handValue(cards)
  return total < 17 || (total === 17 && soft && rules.dealerHitsSoft17)
}

/** Dealer has an Ace or ten up and a natural underneath. */
export const dealerHasNatural = (dealer) => tenOrAce(dealer[0]) && isNatural(dealer)

/** Settles one hand against the dealer's final cards. */
export function settleHand(h, handCount, dealer, rules) {
  const dealerTotal = handValue(dealer).total
  const dealerBJ = isNatural(dealer)
  const total = handValue(h.cards).total
  const natural = handCount === 1 && !h.fromSplit && isNatural(h.cards)
  let outcome
  let payout = 0
  if (natural && dealerBJ) [outcome, payout] = ['push', h.bet]
  else if (natural) [outcome, payout] = ['blackjack', h.bet + Math.floor(h.bet * rules.blackjackPays)]
  else if (dealerBJ) outcome = 'lose'
  else if (total > 21) outcome = 'bust'
  else if (dealerTotal > 21 || total > dealerTotal) [outcome, payout] = ['win', h.bet * 2]
  else if (total === dealerTotal) [outcome, payout] = ['push', h.bet]
  else outcome = 'lose'
  h.done = true
  h.outcome = outcome
  h.payout = payout
}

/** Resolves the side bets on a seat's first two cards and the dealer's up card. */
export function resolveSideBets(cards, up, side, rules) {
  const out = { pairs: null, threes: null }
  if (side.pairs) {
    const hit = perfectPairs(cards[0], cards[1], rules.sideBets.perfectPairs.pays)
    out.pairs = { bet: side.pairs, kind: hit?.kind ?? null, payout: hit ? side.pairs * (hit.pays + 1) : 0 }
  }
  if (side.threes) {
    const hit = twentyOnePlusThree([cards[0], cards[1], up], rules.sideBets.twentyOnePlusThree.pays)
    out.threes = { bet: side.threes, kind: hit?.kind ?? null, payout: hit ? side.threes * (hit.pays + 1) : 0 }
  }
  return out
}

/** Public form of one hand. */
export function handView(h, handCount) {
  const v = handValue(h.cards)
  return {
    cards: h.cards.map(cardName),
    bet: h.bet,
    total: v.total,
    soft: v.soft,
    doubled: h.doubled,
    fromSplit: h.fromSplit,
    blackjack: handCount === 1 && !h.fromSplit && isNatural(h.cards),
    outcome: h.outcome,
    payout: h.payout,
  }
}

// ------------------------------------------------------- solo round state

const clone = (s) => structuredClone(s)
const draw = (s) => s.shoe[s.pos++]
const upCard = (s) => s.dealer[0]

/**
 * Deals a new solo round: player, dealer up, player, dealer hole. The caller
 * has already validated the stakes. Returns the new state; it may already be
 * settled (dealer or player blackjack). `shoe` is only passed by tests.
 */
export function newRound({ bet, side = {} }, rules, rng, shoe = buildShoe(rules.decks, rng)) {
  const s = {
    shoe,
    pos: 0,
    dealer: [],
    hands: [makeHand([], bet)],
    active: 0,
    phase: 'player',
    insurance: null, // { bet } once decided; bet 0 = declined
    side: { pairs: null, threes: null },
    wagered: bet,
    returned: 0,
  }
  const hand = s.hands[0]
  hand.cards.push(draw(s))
  s.dealer.push(draw(s))
  hand.cards.push(draw(s))
  s.dealer.push(draw(s))

  s.side = resolveSideBets(hand.cards, upCard(s), side, rules)
  s.wagered += (s.side.pairs?.bet ?? 0) + (s.side.threes?.bet ?? 0)

  if (rules.insurance && rankOf(upCard(s)) === 0) {
    s.phase = 'insurance'
    return s
  }
  return peek(s, rules)
}

/** Dealer checks the hole card (Ace or ten up). Ends the round on any natural. */
function peek(s, rules) {
  if (dealerHasNatural(s.dealer)) return settle(s, rules)
  if (isNatural(s.hands[0].cards)) return settle(s, rules)
  s.phase = 'player'
  return prepare(s, rules)
}

function prepare(s, rules) {
  return prepareHands(s, rules, () => draw(s)) ? dealerTurn(s, rules) : s
}

/** Actions the player may take right now (ignoring their balance). */
export function availableActions(s, rules) {
  if (s.phase === 'insurance') return ['insurance', 'no-insurance']
  if (s.phase !== 'player') return []
  return handActions(s.hands[s.active], s.hands.length, rules)
}

/** Coins the given action takes from the player's balance. */
export function actionCost(s, action) {
  if (action === 'insurance') return Math.floor(s.hands[0].bet / 2)
  if (action === 'double' || action === 'split') return s.hands[s.active].bet
  return 0
}

/**
 * Applies one player action and returns the new state (the input is not
 * changed). Throws an Error with code ILLEGAL_ACTION if it isn't allowed.
 */
export function applyAction(state, action, rules) {
  if (!availableActions(state, rules).includes(action)) throw illegal()
  const s = clone(state)
  if (action === 'insurance' || action === 'no-insurance') {
    const cost = actionCost(s, action)
    s.wagered += cost
    s.insurance = { bet: cost }
    return peek(s, rules)
  }
  s.wagered += playHand(s, action, rules, () => draw(s))
  return prepare(s, rules)
}

/** Dealer reveals and draws (only if some hand is still alive), then the round settles. */
function dealerTurn(s, rules) {
  if (s.hands.some((h) => handValue(h.cards).total <= 21)) {
    while (dealerMustHit(s.dealer, rules)) s.dealer.push(draw(s))
  }
  return settle(s, rules)
}

function settle(s, rules) {
  const dealerBJ = isNatural(s.dealer)
  for (const h of s.hands) settleHand(h, s.hands.length, s.dealer, rules)
  if (s.insurance) s.insurance.payout = dealerBJ ? s.insurance.bet * 3 : 0
  s.returned =
    s.hands.reduce((t, h) => t + h.payout, 0) + (s.insurance?.payout ?? 0) + (s.side.pairs?.payout ?? 0) + (s.side.threes?.payout ?? 0)
  s.phase = 'settled'
  s.active = -1
  return s
}

/** What the player may see: the hole card stays hidden until the round ends. */
export function publicView(s, rules) {
  const settled = s.phase === 'settled'
  const dealerCards = settled ? s.dealer : [s.dealer[0]]
  const dv = handValue(dealerCards)
  return {
    phase: s.phase,
    active: s.active,
    dealer: { cards: settled ? s.dealer.map(cardName) : [cardName(s.dealer[0]), null], total: dv.total, soft: dv.soft, blackjack: settled && isNatural(s.dealer) },
    hands: s.hands.map((h) => handView(h, s.hands.length)),
    insurance: s.insurance && { bet: s.insurance.bet, payout: s.insurance.payout ?? null },
    side: s.side,
    actions: availableActions(s, rules),
    wagered: s.wagered,
    returned: settled ? s.returned : null,
  }
}
