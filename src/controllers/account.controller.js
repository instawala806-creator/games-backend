import { GameRound } from '../models/GameRound.js'
import { Transaction } from '../models/Transaction.js'

export async function getWallet(req, res) {
  const { page, limit } = req.valid.query
  const filter = { user: req.user._id }
  const [items, total] = await Promise.all([
    Transaction.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Transaction.countDocuments(filter),
  ])
  res.json({
    balance: req.user.balance,
    transactions: items.map((t) => ({
      id: t._id.toString(),
      type: t.type,
      amount: t.amount,
      balanceAfter: t.balanceAfter,
      gameId: t.gameId,
      roundId: t.round?.toString(),
      note: t.note,
      createdAt: t.createdAt,
    })),
    page,
    limit,
    total,
  })
}

export async function getHistory(req, res) {
  const { page, limit, gameId } = req.valid.query
  const filter = { user: req.user._id, ...(gameId && { gameId }) }
  const [items, total] = await Promise.all([
    GameRound.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    GameRound.countDocuments(filter),
  ])
  res.json({
    rounds: items.map((r) => ({
      id: r._id.toString(),
      gameId: r.gameId,
      stake: r.stake,
      cost: r.cost,
      win: r.win,
      isFreeSpin: r.isFreeSpin,
      grid: r.outcome?.grid,
      balanceAfter: r.balanceAfter,
      createdAt: r.createdAt,
    })),
    page,
    limit,
    total,
  })
}
