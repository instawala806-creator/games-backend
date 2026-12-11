import * as admin from '../services/admin.service.js'
import { audit } from '../services/audit.service.js'
import { AppError } from '../utils/AppError.js'

// The admin panel's HTTP surface.
//
// The guard rails that matter live here, not in the browser: an operator
// cannot lock themselves out, and every write leaves an audit entry naming
// who did it, to whom, and why.

export async function getOverview(_req, res) {
  res.json(await admin.overview())
}

export async function getUsers(req, res) {
  res.json(await admin.listUsers(req.valid.query))
}

export async function getUser(req, res) {
  res.json(await admin.userDetail(req.params.id))
}

/** Refuses a change that would leave the operator unable to come back in. */
function guardSelf(req, { status, role }) {
  if (String(req.user._id) !== String(req.params.id)) return
  if (status === 'suspended') throw new AppError(409, 'SELF_LOCKOUT', 'You cannot suspend your own account.')
  if (role && role !== 'admin') throw new AppError(409, 'SELF_LOCKOUT', 'You cannot remove your own admin access.')
}

export async function patchUser(req, res) {
  const { status, role } = req.valid.body
  guardSelf(req, { status, role })
  const user = await admin.setUserFlags(req.params.id, { status, role })
  await audit(req, 'admin.user_updated', { target: req.params.id, meta: { status, role } })
  res.json({ user })
}

export async function postAdjust(req, res) {
  const { amount, note } = req.valid.body
  const { balance, username } = await admin.adjustBalance({ userId: req.params.id, amount, note })
  // The reason is part of the record, not a comment: an adjustment without
  // one cannot be reconciled by anybody reading the ledger later.
  await audit(req, 'admin.balance_adjusted', { target: req.params.id, meta: { amount, note, balance, username } })
  res.json({ balance })
}

export async function getGames(_req, res) {
  res.json({ games: await admin.listGameConfigs() })
}

export async function patchGame(req, res) {
  const game = await admin.updateGame(req.params.gameId, req.valid.body)
  await audit(req, 'admin.game_updated', {
    target: req.params.gameId,
    meta: { enabled: req.valid.body.enabled, status: req.valid.body.status, version: game.version },
  })
  res.json({ game })
}

export async function getRounds(req, res) {
  res.json(await admin.listRounds(req.valid.query))
}

export async function getActivity(req, res) {
  res.json(await admin.listActivity(req.valid.query))
}
