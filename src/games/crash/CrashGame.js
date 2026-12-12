import { ONE, crashPointFrom, multiplierAt, payoutFor } from './engine.js'

/** A refusal the player caused and should read: never logged as a fault. */
export class CrashError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CrashError'
    this.code = code
  }
}

const now = () => Date.now()
const key = (userId, slot) => `${userId}:${slot}`

/**
 * One table of Brass Ascent, shared by everybody in the room.
 *
 * The server owns the clock and the crash point. Clients are told when the
 * round took off and how fast the climb grows, and draw the curve
 * themselves; nothing a client sends can change what the multiplier is at a
 * given moment, only whether a bet got out before the bust.
 *
 * Phases run on a loop: betting → running → crashed → betting.
 *
 * Every public method goes through `run`, a single promise queue, so two
 * cash-outs arriving in the same millisecond are still settled one after the
 * other against one consistent state. If a step throws for a reason that is
 * not the player's fault, the round is voided and every stake handed back.
 */
export class CrashGame {
  constructor({ config, version, deps }) {
    this.config = config
    this.version = version
    this.deps = deps

    this.phase = 'idle'
    this.round = null // { id, roundNo, seed, hash, crashPoint, startedAt }
    this.bets = new Map() // "userId:slot" -> bet
    this.history = []
    this.phaseEndsAt = 0
    this.commitment = deps.chain.commitment

    this.queue = Promise.resolve()
    this.timer = null
    this.timerToken = 0
    this.ticker = null
    this.stopped = false
  }

  // ------------------------------------------------------------ plumbing

  /** Serialises every state change, and cleans up after a real failure. */
  run(fn) {
    const next = this.queue.then(async () => {
      if (this.stopped) return undefined
      try {
        return await fn()
      } catch (err) {
        if (err instanceof CrashError) throw err
        await this.recover(err)
        throw err
      }
    })
    this.queue = next.catch(() => {})
    return next
  }

  /** A timer that a newer phase silently cancels. */
  schedule(ms, fn) {
    const token = ++this.timerToken
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      if (this.stopped || token !== this.timerToken) return
      this.run(fn).catch((err) => this.deps.onError?.(err))
    }, Math.max(0, ms))
    this.timer.unref?.()
  }

  clearTimers() {
    this.timerToken++
    clearTimeout(this.timer)
    clearInterval(this.ticker)
    this.timer = null
    this.ticker = null
  }

  /** Something broke mid-round: hand every stake back and start again. */
  async recover(err) {
    this.deps.onError?.(err)
    this.clearTimers()
    const round = this.round
    this.round = null
    this.bets.clear()
    this.phase = 'idle'
    if (round?.id) {
      try {
        await this.deps.bank.refundRound(round.id, 'Round cancelled')
      } catch (refundErr) {
        this.deps.onError?.(refundErr)
      }
    }
    this.deps.notifyAll?.('That round was cancelled. Every stake has been returned.')
    this.emit()
    this.schedule(1500, () => this.openBetting())
  }

  /**
   * Shuts the table down. A round in the air is voided and every stake
   * handed back here and now: leaving it for the next boot to find would
   * keep players' coins locked up for as long as the server is down.
   */
  async stop() {
    this.stopped = true
    this.clearTimers()
    const round = this.round
    const hadBets = this.bets.size > 0
    this.round = null
    this.bets.clear()
    const closing = this.phase !== 'crashed' && this.phase !== 'idle'
    this.phase = 'idle'
    if (round?.id && closing) {
      try {
        await this.deps.bank.refundRound(round.id, 'Table closed')
        if (hadBets) this.deps.notifyAll?.('The table is closing. Every stake on the board has been returned.')
      } catch (err) {
        this.deps.onError?.(err)
      }
    }
  }

  // -------------------------------------------------------------- the loop

  start() {
    return this.run(() => this.openBetting())
  }

  /** Opens the next round: its result is fixed here, before any bet lands. */
  async openBetting() {
    this.clearTimers()
    this.bets.clear()

    const fresh = await this.deps.loadConfig?.()
    if (fresh) {
      this.config = fresh.settings
      this.version = fresh.version
    }
    const { salt, houseEdge, maxMultiplier, betSeconds } = this.config

    const { roundNo, seed, hash, commitment } = await this.deps.chain.next()
    const crashPoint = Math.min(crashPointFrom(seed, salt, houseEdge), maxMultiplier)
    const id = await this.deps.bank.openRound({ roundNo, seed, hash, crashPoint, version: this.version, commitment })

    // A chain is finite: the table moves on to a freshly committed one when
    // the old runs out, and from that round the published commitment is the
    // new one. Each round carries the commitment it was fixed under.
    this.commitment = commitment ?? this.deps.chain.commitment ?? this.commitment
    this.round = { id, roundNo, seed, hash, crashPoint, commitment: this.commitment, startedAt: null }
    this.phase = 'betting'
    this.phaseEndsAt = now() + betSeconds * 1000
    this.emit()
    this.schedule(betSeconds * 1000, () => this.takeOff())
  }

  /** Betting closes and the climb begins. Rounds run even with nobody on board. */
  async takeOff() {
    if (this.phase !== 'betting' || !this.round) return
    const startedAt = now()
    this.round.startedAt = startedAt
    this.phase = 'running'
    this.phaseEndsAt = 0
    await this.deps.bank.startRound(this.round.id, new Date(startedAt))
    this.emit()

    this.ticker = setInterval(() => {
      if (this.stopped) return
      this.run(() => this.tick()).catch((err) => this.deps.onError?.(err))
    }, this.config.tickMs)
    this.ticker.unref?.()
  }

  async tick() {
    if (this.phase !== 'running' || !this.round) return
    // One reading of the clock for both numbers: a tick must be exactly what
    // the published formula gives for the instant it is stamped with, or
    // clients drawing the curve themselves would drift away from the server.
    const at = now()
    const reached = multiplierAt(at - this.round.startedAt, this.config.growthRate)
    if (reached >= this.round.crashPoint) return this.bust()
    await this.settleAutos(reached)
    this.deps.tick?.({ multiplier: reached, at })
  }

  /** Pays every auto cash-out the climb has now passed, at its exact target. */
  async settleAutos(reached) {
    const due = [...this.bets.values()]
      .filter((b) => !b.cashedAt && b.autoCashOut && b.autoCashOut <= reached)
      .sort((a, b) => a.autoCashOut - b.autoCashOut)
    for (const bet of due) await this.payOut(bet, bet.autoCashOut, true)
    if (!due.length) return
    for (const userId of new Set(due.map((b) => String(b.user)))) this.emitMine(userId)
    this.emit()
  }

  /** The climb ends. Auto cash-outs below the bust still win — tick timing never costs a player. */
  async bust() {
    if (this.phase !== 'running' || !this.round) return
    clearInterval(this.ticker)
    this.ticker = null
    this.phase = 'crashed'

    const { crashPoint } = this.round
    const missed = [...this.bets.values()]
      .filter((b) => !b.cashedAt && b.autoCashOut && b.autoCashOut <= crashPoint)
      .sort((a, b) => a.autoCashOut - b.autoCashOut)
    for (const bet of missed) await this.payOut(bet, bet.autoCashOut, true)

    const lost = [...this.bets.values()].filter((b) => !b.cashedAt)
    for (const bet of lost) {
      bet.settled = true
      await this.deps.bank.settle(bet, { round: this.round, version: this.version, payout: 0, multiplier: null })
    }

    // Everyone who played this round now knows exactly how it went for them.
    for (const userId of new Set([...this.bets.values()].map((b) => String(b.user)))) {
      this.emitMine(userId)
      this.emitSettled(userId)
    }

    const crashedAt = new Date()
    await this.deps.bank.closeRound(this.round.id, crashedAt)
    this.history.unshift({ roundNo: this.round.roundNo, crashPoint, hash: this.round.hash, at: crashedAt.toISOString() })
    if (this.history.length > this.config.historyLength) this.history.length = this.config.historyLength

    this.phaseEndsAt = now() + this.config.resultSeconds * 1000
    this.emit()
    this.schedule(this.config.resultSeconds * 1000, () => this.openBetting())
  }

  async payOut(bet, multiplier, auto) {
    const payout = payoutFor(bet.stake, multiplier, this.config.maxProfit)
    bet.cashedAt = multiplier
    bet.auto = auto
    bet.payout = payout
    bet.settled = true
    await this.deps.bank.settle(bet, { round: this.round, version: this.version, payout, multiplier })
  }

  // ------------------------------------------------------- player actions

  /** Puts a stake on the board. Only while betting is open, one bet per slot. */
  placeBet(user, { slot, stake, autoCashOut = null }) {
    return this.run(async () => {
      const c = this.config
      if (this.phase !== 'betting') throw new CrashError('BETS_CLOSED', 'Betting is closed for this round.')
      if (!Number.isInteger(slot) || slot < 0 || slot >= c.betSlots) throw new CrashError('BAD_SLOT', 'That bet slot does not exist.')
      if (!Number.isInteger(stake) || stake < c.minBet || stake > c.maxBet) {
        throw new CrashError('BAD_STAKE', `Bets run from ${c.minBet} to ${c.maxBet} coins.`)
      }
      if (autoCashOut != null) {
        if (!Number.isInteger(autoCashOut) || autoCashOut < c.autoCashOut.min || autoCashOut > c.autoCashOut.max) {
          throw new CrashError('BAD_AUTO', `Auto cash-out runs from ${(c.autoCashOut.min / ONE).toFixed(2)}× to ${(c.autoCashOut.max / ONE).toFixed(2)}×.`)
        }
      }
      if (this.bets.has(key(user.id, slot))) throw new CrashError('ALREADY_BET', 'That slot already has a bet this round.')

      // Everybody on a crash table wins together, so the house's risk for a
      // round is the whole board, not one bet. Two caps hold that in check.
      const mine = this.stakedBy(user.id)
      if (mine + stake > c.maxUserRoundStake) {
        const room = Math.max(0, c.maxUserRoundStake - mine)
        throw new CrashError('PLAYER_LIMIT', room > 0 ? `You can stake ${room} more coins this round.` : 'You are at your limit for this round.')
      }
      const board = this.totalStaked()
      if (board + stake > c.maxRoundStake) {
        const room = Math.max(0, c.maxRoundStake - board)
        throw new CrashError('TABLE_LIMIT', room > 0 ? `The table has room for ${room} more coins this round.` : 'The table is full for this round.')
      }

      const ok = await this.deps.bank.debit(user.id, stake, { roundId: this.round.id, slot, username: user.name, autoCashOut })
      if (!ok) throw new CrashError('INSUFFICIENT_FUNDS', 'Not enough coins for that bet.')

      const bet = { user: user.id, username: user.name, slot, stake, autoCashOut, cashedAt: null, auto: false, payout: 0, settled: false }
      this.bets.set(key(user.id, slot), bet)
      this.emit()
      this.emitMine(user.id)
      return bet
    })
  }

  /** Takes a bet back before take-off. */
  cancelBet(userId, slot) {
    return this.run(async () => {
      if (this.phase !== 'betting') throw new CrashError('BETS_CLOSED', 'The round has already started.')
      const bet = this.bets.get(key(userId, slot))
      if (!bet) throw new CrashError('NO_BET', 'There is no bet in that slot.')
      await this.deps.bank.refundBet(this.round.id, bet, 'Bet cancelled')
      this.bets.delete(key(userId, slot))
      this.emit()
      this.emitMine(userId)
      return bet.stake
    })
  }

  /** Leaves the climb now, at whatever the server's clock says. */
  cashOut(userId, slot) {
    return this.run(async () => {
      if (this.phase !== 'running' || !this.round) throw new CrashError('NOT_RUNNING', 'No round is in the air right now.')
      const bet = this.bets.get(key(userId, slot))
      if (!bet) throw new CrashError('NO_BET', 'There is no bet in that slot.')
      if (bet.cashedAt) throw new CrashError('ALREADY_OUT', 'That bet is already out.')

      const reached = multiplierAt(now() - this.round.startedAt, this.config.growthRate)
      if (reached >= this.round.crashPoint) throw new CrashError('TOO_LATE', 'Too late — the round has flown away.')

      await this.payOut(bet, reached, false)
      this.emit()
      this.emitMine(userId)
      return { multiplier: reached, payout: bet.payout }
    })
  }

  /** Everything on the board right now. */
  totalStaked() {
    let total = 0
    for (const b of this.bets.values()) total += b.stake
    return total
  }

  /** What one player already has on the board, across their slots. */
  stakedBy(userId) {
    let total = 0
    for (const b of this.bets.values()) if (String(b.user) === String(userId)) total += b.stake
    return total
  }

  /**
   * How the last rounds fell. Players read a crash table through its recent
   * results, so the shape of them is worth showing honestly — including the
   * reminder that it says nothing about the next round.
   */
  stats() {
    const h = this.history
    if (!h.length) return { rounds: 0, bands: { low: 0, mid: 0, high: 0 }, best: null, average: null }
    let low = 0
    let mid = 0
    let high = 0
    let sum = 0
    let best = h[0]
    for (const r of h) {
      if (r.crashPoint < 200) low++
      else if (r.crashPoint < 1000) mid++
      else high++
      sum += r.crashPoint
      if (r.crashPoint > best.crashPoint) best = r
    }
    return {
      rounds: h.length,
      bands: { low, mid, high },
      best: { roundNo: best.roundNo, crashPoint: best.crashPoint },
      average: Math.round(sum / h.length),
    }
  }

  // ---------------------------------------------------------------- views

  /** What everyone in the room sees. Names are masked; the seed stays hidden until the bust. */
  view() {
    const crashed = this.phase === 'crashed'
    const r = this.round
    return {
      phase: this.phase,
      serverNow: now(),
      phaseEndsAt: this.phaseEndsAt || null,
      roundNo: r?.roundNo ?? null,
      startedAt: r?.startedAt ?? null,
      growthRate: this.config.growthRate,
      tickMs: this.config.tickMs,
      maxMultiplier: this.config.maxMultiplier,
      crashPoint: crashed ? r.crashPoint : null,
      seed: crashed ? r.seed : null,
      hash: crashed ? r.hash : null,
      commitment: r?.commitment ?? this.commitment,
      players: [...this.bets.values()]
        .map((b) => ({
          name: this.deps.mask(b.username),
          slot: b.slot,
          stake: b.stake,
          cashedAt: b.cashedAt,
          payout: b.payout,
        }))
        .sort((a, b) => b.stake - a.stake)
        .slice(0, 60),
      totals: {
        players: new Set([...this.bets.values()].map((b) => b.user)).size,
        bets: this.bets.size,
        staked: this.totalStaked(),
        tableRoom: Math.max(0, this.config.maxRoundStake - this.totalStaked()),
      },
      history: this.history,
      stats: this.stats(),
    }
  }

  /** One player's own bets, sent only to them. */
  mine(userId) {
    return [...this.bets.values()]
      .filter((b) => String(b.user) === String(userId))
      .map((b) => ({ slot: b.slot, stake: b.stake, autoCashOut: b.autoCashOut, cashedAt: b.cashedAt, auto: b.auto, payout: b.payout }))
  }

  emit() {
    this.deps.emit?.(this.view())
  }

  emitMine(userId) {
    this.deps.emitMine?.(String(userId), this.mine(userId))
  }

  /** One player's bottom line for the round that just ended. */
  emitSettled(userId) {
    const bets = [...this.bets.values()].filter((b) => String(b.user) === String(userId))
    if (!bets.length) return
    this.deps.emitSettled?.(String(userId), {
      roundNo: this.round.roundNo,
      crashPoint: this.round.crashPoint,
      staked: bets.reduce((t, b) => t + b.stake, 0),
      paid: bets.reduce((t, b) => t + b.payout, 0),
      cashedAt: bets.filter((b) => b.cashedAt).map((b) => b.cashedAt),
      // Per slot as well as in total: an auto-play run follows its own slot,
      // and must not be steered by what the other slot happened to do.
      bets: bets.map((b) => ({ slot: b.slot, stake: b.stake, payout: b.payout, cashedAt: b.cashedAt, auto: b.auto })),
    })
  }
}
