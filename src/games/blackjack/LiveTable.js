import {
  buildShoe,
  cardName,
  dealerHasNatural,
  dealerMustHit,
  handActions,
  handValue,
  handView,
  isNatural,
  makeHand,
  playHand,
  prepareHands,
  rankOf,
  resolveSideBets,
  settleHand,
} from './engine.js'

// One live blackjack table: up to `seats` players share a dealer and a shoe.
// Everything that changes the table runs through a single queue, so actions,
// timers and payouts never interleave. Money moves only through `bank`
// (database), the shoe and hole card never leave this object, and every
// change is broadcast with `emit(view)`.
//
// Round: betting (timer starts at the first bet; closes early once every
// seated player has bet) → deal → insurance (dealer Ace) → each seat in turn
// (timer; running out of time stands) → dealer → settle → short pause.

export class TableError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve())
const stakeTotal = (s) => s.main + (s.pairs || 0) + (s.threes || 0)

/** Checks one player's stakes against the table limits. */
export function validateStakes(stake, rules) {
  const step = rules.betStep
  const { main, pairs = 0, threes = 0 } = stake
  if (!Number.isInteger(main) || main < rules.minBet || main > rules.maxBet || main % step) {
    throw new TableError('INVALID_BET', `Bets are ${rules.minBet}–${rules.maxBet} coins, in steps of ${step}.`)
  }
  for (const [amount, cfg] of [
    [pairs, rules.sideBets.perfectPairs],
    [threes, rules.sideBets.twentyOnePlusThree],
  ]) {
    if (!amount) continue
    if (!cfg.enabled) throw new TableError('SIDE_BET_CLOSED', 'That side bet is closed.')
    if (!Number.isInteger(amount) || amount < rules.minBet || amount > cfg.max || amount % step) {
      throw new TableError('INVALID_SIDE_BET', `Side bets are ${rules.minBet}–${cfg.max} coins, in steps of ${step}.`)
    }
  }
  return { main, pairs: pairs || 0, threes: threes || 0 }
}

export class LiveTable {
  /**
   * @param deps.bank      money + records (see blackjackLive.service.js)
   * @param deps.loadRules async () => { rules, version, enabled }
   * @param deps.emit      (view) => void, broadcast to everyone watching
   * @param deps.notify    (userId, notice) => void, a message for one player
   * @param deps.rng       (max) => int, a CSPRNG
   * @param deps.timing    { second, deal, dealer, reveal } in ms
   */
  constructor({ id, name, seats, rules, deps }) {
    this.id = id
    this.name = name
    this.rules = rules
    this.version = 0
    this.deps = deps
    this.seats = Array.from({ length: seats }, () => null)
    this.phase = 'idle'
    this.deadline = null
    this.turn = null
    this.dealer = []
    this.shoe = null
    this.pos = 0
    this.roundId = null
    this.history = []
    this.chain = Promise.resolve()
    this.timerToken = 0
    this.timer = null
    this.closing = false
  }

  // ------------------------------------------------------------ plumbing

  /** Runs fn after everything queued before it. Resolves with fn's result or rejects with its error. */
  run(fn) {
    const next = this.chain.then(async () => {
      try {
        return await fn()
      } catch (err) {
        // A database or code error mid-round must not freeze the table.
        if (!(err instanceof TableError) && this.roundId) await this.recover(err)
        throw err
      }
    })
    this.chain = next.catch(() => {})
    return next
  }

  schedule(ms, fn) {
    this.clearTimer()
    const token = ++this.timerToken
    this.timer = setTimeout(() => {
      this.run(async () => {
        if (token === this.timerToken) await fn()
      }).catch((err) => this.deps.onError?.(err))
    }, ms)
    this.timer.unref?.()
  }

  clearTimer() {
    this.timerToken++
    clearTimeout(this.timer)
    this.timer = null
  }

  stop() {
    this.clearTimer()
    for (const seat of this.seats) clearTimeout(seat?.graceTimer)
    this.closing = true
  }

  draw() {
    return this.shoe[this.pos++]
  }

  seatOf(userId) {
    return this.seats.findIndex((s) => s?.userId === userId)
  }

  mySeat(userId) {
    const i = this.seatOf(userId)
    if (i < 0) throw new TableError('NOT_SEATED', 'Take a seat first.')
    return this.seats[i]
  }

  publish() {
    this.deps.emit(this.view())
  }

  async pace(ms) {
    this.publish()
    await sleep(ms)
  }

  get seconds() {
    return this.deps.timing.second
  }

  // ------------------------------------------------------- seats & bets

  sit(user, index) {
    return this.run(() => {
      if (!Number.isInteger(index) || index < 0 || index >= this.seats.length) throw new TableError('BAD_SEAT', 'That seat does not exist.')
      if (this.seatOf(user.id) >= 0) throw new TableError('ALREADY_SEATED', 'You already have a seat here.')
      if (this.seats[index]) throw new TableError('SEAT_TAKEN', 'Someone just took that seat.')
      this.seats[index] = { userId: user.id, name: user.name, stake: null, play: null, idle: 0, away: false, leaving: false, graceTimer: null, sawBetting: this.phase === 'betting' || this.phase === 'idle' }
      if (this.phase === 'idle') this.phase = 'betting'
      this.publish()
      return index
    })
  }

  leave(userId) {
    return this.run(() => {
      const i = this.seatOf(userId)
      if (i < 0) return false
      const seat = this.seats[i]
      clearTimeout(seat.graceTimer)
      if (seat.play && this.inRound()) {
        seat.leaving = true // finishes this round (timers act for them), then the seat frees up
      } else {
        this.seats[i] = null
        this.afterSeatsChanged()
      }
      this.publish()
      return true
    })
  }

  /** The player's last connection dropped (or came back). */
  setAway(userId, away) {
    return this.run(() => {
      const i = this.seatOf(userId)
      if (i < 0) return
      const seat = this.seats[i]
      seat.away = away
      clearTimeout(seat.graceTimer)
      if (away && !(seat.play && this.inRound())) {
        this.startGrace(seat) // a reload or a short drop keeps the seat for a little while
      } else if (away && this.turn === i && this.phase === 'playing') {
        this.schedule(2 * this.seconds, () => this.autoStand(i)) // don't keep the table waiting
      }
      this.publish()
    })
  }

  bet(userId, stake) {
    return this.run(async () => {
      if (this.phase !== 'betting') throw new TableError('BETS_CLOSED', 'Bets are closed. Wait for the next round.')
      const seat = this.mySeat(userId)
      const clean = validateStakes(stake, this.rules)
      const balance = await this.deps.bank.balance(userId)
      if (balance < stakeTotal(clean)) throw new TableError('INSUFFICIENT_BALANCE', 'Not enough coins for this bet.')
      seat.stake = clean
      seat.idle = 0
      const live = this.rules.live
      if (!this.deadline) {
        this.deadline = Date.now() + live.betSeconds * this.seconds
        this.schedule(live.betSeconds * this.seconds, () => this.closeBetting())
      }
      // Everyone seated has bet: close early (a short beat so the last chip shows).
      if (this.seats.every((s) => !s || s.stake)) {
        const soon = Math.min(this.deadline - Date.now(), 1.5 * this.seconds)
        this.deadline = Date.now() + soon
        this.schedule(soon, () => this.closeBetting())
      }
      this.publish()
      return clean
    })
  }

  clearBet(userId) {
    return this.run(() => {
      if (this.phase !== 'betting') throw new TableError('BETS_CLOSED', 'Bets are closed.')
      this.mySeat(userId).stake = null
      if (this.seats.every((s) => !s?.stake)) {
        this.clearTimer()
        this.deadline = null
      }
      this.publish()
    })
  }

  /** Frees an away player's seat unless they come back within `reconnectSeconds`. */
  startGrace(seat) {
    const { userId } = seat
    clearTimeout(seat.graceTimer)
    seat.graceTimer = setTimeout(() => {
      this.run(() => {
        const j = this.seatOf(userId)
        if (j < 0 || !this.seats[j].away || (this.seats[j].play && this.inRound())) return
        this.seats[j] = null
        this.afterSeatsChanged()
        this.publish()
      }).catch((err) => this.deps.onError?.(err))
    }, this.rules.live.reconnectSeconds * this.seconds)
    seat.graceTimer.unref?.()
  }

  /**
   * Cancels the current round after an unexpected error: every player who has
   * not been paid yet gets their stake back, and betting opens again.
   */
  async recover(err) {
    this.deps.onError?.(err)
    const roundId = this.roundId
    this.clearTimer()
    this.roundId = null
    try {
      await this.deps.bank.refundRound(roundId)
      this.deps.notifyAll?.(this, 'Something went wrong, so this round was cancelled. Your stake has been returned.')
    } catch (refundErr) {
      // Left "active" in the database: refunded automatically on the next start.
      this.deps.onError?.(refundErr)
      this.deps.notifyAll?.(this, 'This round was cancelled. Any unpaid stake will be returned shortly.')
    }
    for (const s of this.seats) {
      if (!s) continue
      s.play = null
      s.stake = null
    }
    this.dealer = []
    this.shoe = null
    this.turn = null
    this.deadline = null
    this.phase = this.seats.some(Boolean) ? 'betting' : 'idle'
    this.publish()
  }

  inRound() {
    return ['dealing', 'insurance', 'playing', 'dealer'].includes(this.phase)
  }

  afterSeatsChanged() {
    if (this.seats.some(Boolean)) return
    if (this.phase === 'betting') {
      this.clearTimer()
      this.deadline = null
      this.phase = 'idle'
    }
  }

  // --------------------------------------------------------------- round

  async closeBetting() {
    this.clearTimer()
    this.deadline = null
    const { rules, version, enabled } = await this.deps.loadRules()
    this.rules = rules
    this.version = version
    if (!enabled) {
      for (const s of this.seats) if (s) s.stake = null
      this.phase = this.seats.some(Boolean) ? 'betting' : 'idle'
      this.deps.notifyAll?.(this, 'The table is closed for now. No coins were taken.')
      return this.publish()
    }

    const players = this.seats.map((s, i) => (s?.stake ? i : -1)).filter((i) => i >= 0)
    if (!players.length) {
      this.phase = this.seats.some(Boolean) ? 'betting' : 'idle'
      return this.publish()
    }
    this.phase = 'dealing'
    this.roundId = await this.deps.bank.openRound(this.id, version)

    for (const i of players) {
      const seat = this.seats[i]
      const cost = stakeTotal(seat.stake)
      const ok = await this.deps.bank.debit(seat.userId, cost, { roundId: this.roundId, seat: i })
      if (!ok) {
        seat.stake = null
        this.deps.notify(seat.userId, 'Not enough coins: your bet was not placed this round.')
        continue
      }
      seat.play = {
        hands: [makeHand([], seat.stake.main)],
        active: 0,
        side: { pairs: null, threes: null },
        insurance: null,
        wagered: cost,
        returned: null,
        done: false,
      }
    }
    const dealt = this.seats.map((s, i) => (s?.play ? i : -1)).filter((i) => i >= 0)
    if (!dealt.length) {
      await this.deps.bank.closeRound(this.roundId, [], 'void')
      this.phase = 'betting'
      return this.publish()
    }

    // Deal: one card to each seat, dealer up, a second to each seat, dealer hole.
    this.shoe = this.deps.makeShoe?.(rules) ?? buildShoe(rules.decks, this.deps.rng)
    this.pos = 0
    this.dealer = []
    const t = this.deps.timing
    for (let pass = 0; pass < 2; pass++) {
      for (const i of dealt) {
        this.seats[i].play.hands[0].cards.push(this.draw())
        await this.pace(t.deal)
      }
      this.dealer.push(this.draw())
      await this.pace(t.deal)
    }
    for (const i of dealt) {
      const seat = this.seats[i]
      seat.play.side = resolveSideBets(seat.play.hands[0].cards, this.dealer[0], seat.stake, rules)
    }

    if (rules.insurance && rankOf(this.dealer[0]) === 0) {
      this.phase = 'insurance'
      this.deadline = Date.now() + rules.live.insuranceSeconds * this.seconds
      this.schedule(rules.live.insuranceSeconds * this.seconds, () => this.finishInsurance())
      return this.publish()
    }
    return this.peek()
  }

  insurance(userId, take) {
    return this.run(async () => {
      if (this.phase !== 'insurance') throw new TableError('ILLEGAL_ACTION', 'Insurance is not on offer now.')
      const seat = this.mySeat(userId)
      const play = seat.play
      if (!play) throw new TableError('NOT_PLAYING', 'You are not in this round.')
      if (play.insurance) throw new TableError('ALREADY_DECIDED', 'You already decided.')
      let bet = 0
      if (take) {
        bet = Math.floor(play.hands[0].bet / 2)
        const ok = await this.deps.bank.debit(userId, bet, { roundId: this.roundId, seat: this.seatOf(userId) })
        if (!ok) throw new TableError('INSUFFICIENT_BALANCE', 'Not enough coins for insurance.')
        play.wagered += bet
      }
      play.insurance = { bet, payout: null }
      if (this.seats.every((s) => !s?.play || s.play.insurance)) await this.finishInsurance()
      else this.publish()
    })
  }

  async finishInsurance() {
    this.clearTimer()
    this.deadline = null
    for (const s of this.seats) if (s?.play && !s.play.insurance) s.play.insurance = { bet: 0, payout: null }
    return this.peek()
  }

  async peek() {
    if (dealerHasNatural(this.dealer)) return this.dealerTurn()
    this.phase = 'playing'
    this.turn = null
    return this.nextTurn(0)
  }

  /** Gives the turn to the next seat (from `from`) that still has a hand to play. */
  async nextTurn(from) {
    for (let i = from; i < this.seats.length; i++) {
      const play = this.seats[i]?.play
      if (!play || play.done) continue
      if (prepareHands(play, this.rules, () => this.draw())) {
        play.done = true
        continue
      }
      this.turn = i
      this.startTurnTimer()
      return this.publish()
    }
    this.turn = null
    return this.dealerTurn()
  }

  startTurnTimer() {
    const seat = this.seats[this.turn]
    const secs = seat.away || seat.leaving ? 2 : this.rules.live.actionSeconds
    this.deadline = Date.now() + secs * this.seconds
    const i = this.turn
    this.schedule(secs * this.seconds, () => this.autoStand(i))
  }

  async autoStand(i) {
    if (this.phase !== 'playing' || this.turn !== i) return
    await this.applyMove(i, 'stand')
  }

  act(userId, action) {
    return this.run(async () => {
      if (this.phase !== 'playing') throw new TableError('ILLEGAL_ACTION', 'It is not your turn.')
      const i = this.seatOf(userId)
      if (i < 0 || i !== this.turn) throw new TableError('NOT_YOUR_TURN', 'It is not your turn.')
      await this.applyMove(i, action)
    })
  }

  async applyMove(i, action) {
    const play = this.seats[i].play
    const hand = play.hands[play.active]
    if (!handActions(hand, play.hands.length, this.rules).includes(action)) throw new TableError('ILLEGAL_ACTION', 'That move is not available right now.')
    if (action === 'double' || action === 'split') {
      const ok = await this.deps.bank.debit(this.seats[i].userId, hand.bet, { roundId: this.roundId, seat: i })
      if (!ok) throw new TableError('INSUFFICIENT_BALANCE', 'Not enough coins for that.')
    }
    play.wagered += playHand(play, action, this.rules, () => this.draw())
    if (prepareHands(play, this.rules, () => this.draw())) {
      play.done = true
      this.clearTimer()
      this.turn = null
      this.publish()
      return this.nextTurn(i + 1)
    }
    this.startTurnTimer()
    this.publish()
  }

  async dealerTurn() {
    this.clearTimer()
    this.deadline = null
    this.turn = null
    this.phase = 'dealer'
    const t = this.deps.timing
    await this.pace(t.reveal)
    const alive = this.seats.some((s) => s?.play?.hands.some((h) => handValue(h.cards).total <= 21 && !(s.play.hands.length === 1 && isNatural(h.cards))))
    if (alive && !isNatural(this.dealer)) {
      while (dealerMustHit(this.dealer, this.rules)) {
        this.dealer.push(this.draw())
        await this.pace(t.dealer)
      }
    }
    return this.settle()
  }

  async settle() {
    const dealerBJ = isNatural(this.dealer)
    for (const [i, seat] of this.seats.entries()) {
      const play = seat?.play
      if (!play) continue
      for (const h of play.hands) settleHand(h, play.hands.length, this.dealer, this.rules)
      if (play.insurance) play.insurance.payout = dealerBJ ? play.insurance.bet * 3 : 0
      play.returned =
        play.hands.reduce((t, h) => t + h.payout, 0) + (play.insurance?.payout ?? 0) + (play.side.pairs?.payout ?? 0) + (play.side.threes?.payout ?? 0)
      play.done = true
      await this.deps.bank.settle(seat.userId, {
        roundId: this.roundId,
        tableId: this.id,
        seat: i,
        username: seat.name,
        version: this.version,
        wagered: play.wagered,
        returned: play.returned,
        summary: this.summary(play),
      })
    }
    await this.deps.bank.closeRound(this.roundId, this.dealer.map(cardName), 'settled')
    this.history.unshift(dealerBJ ? 'BJ' : handValue(this.dealer).total > 21 ? 'Bust' : String(handValue(this.dealer).total))
    this.history.length = Math.min(this.history.length, 12)
    this.phase = 'settled'
    this.deadline = Date.now() + this.rules.live.resultSeconds * this.seconds
    this.schedule(this.rules.live.resultSeconds * this.seconds, () => this.nextRound())
    this.publish()
  }

  summary(play) {
    const net = play.returned - play.wagered
    const result = play.hands.some((h) => h.outcome === 'blackjack') ? 'blackjack' : net > 0 ? 'win' : net < 0 ? 'lose' : 'push'
    const dv = handValue(this.dealer)
    return {
      result,
      net,
      dealer: this.dealer.map(cardName),
      dealerTotal: dv.total,
      hands: play.hands.map((h) => ({ cards: h.cards.map(cardName), total: handValue(h.cards).total, outcome: h.outcome, bet: h.bet })),
      side: play.side,
      insurance: play.insurance,
      live: { table: this.id },
    }
  }

  nextRound() {
    this.clearTimer()
    this.deadline = null
    for (const [i, seat] of this.seats.entries()) {
      if (!seat) continue
      if (seat.away && !seat.leaving && seat.play) {
        // Dropped mid-round: the hand was finished for them; keep the seat a moment longer.
        seat.play = null
        seat.stake = null
        this.startGrace(seat)
        continue
      }
      const played = !!seat.play
      seat.play = null
      seat.stake = null
      // Only rounds they could have bet on count as missed.
      if (!played && seat.sawBetting) seat.idle++
      seat.sawBetting = true
      if (seat.leaving) {
        clearTimeout(seat.graceTimer)
        this.seats[i] = null
      }
      else if (seat.idle >= this.rules.live.idleRounds) {
        this.deps.notify(seat.userId, 'You were away for a few rounds, so your seat was freed.')
        this.seats[i] = null
      }
    }
    this.dealer = []
    this.shoe = null
    this.roundId = null
    this.phase = this.seats.some(Boolean) ? 'betting' : 'idle'
    this.publish()
  }

  // ---------------------------------------------------------------- view

  /** What everyone at the table sees. The hole card stays hidden until the dealer's turn. */
  view() {
    const showHole = this.phase === 'dealer' || this.phase === 'settled'
    const dealerCards = this.dealer.map((c, j) => (j === 1 && !showHole ? null : cardName(c)))
    const visible = this.dealer.filter((_, j) => j !== 1 || showHole)
    const dv = handValue(visible)
    return {
      id: this.id,
      name: this.name,
      phase: this.phase,
      deadline: this.deadline,
      now: Date.now(),
      turn: this.turn,
      dealer: { cards: dealerCards, total: visible.length ? dv.total : 0, blackjack: showHole && isNatural(this.dealer) },
      history: this.history,
      seats: this.seats.map((s, i) => {
        if (!s) return { index: i, player: null }
        const play = s.play
        return {
          index: i,
          player: { id: s.userId, name: s.name, away: s.away, leaving: s.leaving },
          stake: s.stake,
          play: play && {
            hands: play.hands.map((h) => handView(h, play.hands.length)),
            active: play.done ? -1 : play.active,
            side: play.side,
            insurance: play.insurance,
            wagered: play.wagered,
            returned: play.returned,
            actions:
              this.phase === 'playing' && this.turn === i && !play.done && play.hands[play.active]
                ? handActions(play.hands[play.active], play.hands.length, this.rules)
                : [],
          },
        }
      }),
    }
  }
}
