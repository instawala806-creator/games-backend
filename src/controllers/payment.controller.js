import * as payment from '../services/payment.service.js'
import { env } from '../config/env.js'

export async function depositOrder(req, res) {
  const { amount } = req.body
  const data = await payment.createDepositOrder(req.user._id, Number(amount))
  res.json({ ...data, keyId: env.RAZORPAY_KEY_ID })
}

export async function depositVerify(req, res) {
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body
  const data = await payment.verifyDeposit(req.user._id, { razorpayOrderId, razorpayPaymentId, razorpaySignature })
  res.json(data)
}

export async function withdrawRequest(req, res) {
  const { amount, bankAccount, ifsc, accountName, upiId } = req.body
  const data = await payment.createWithdrawal(req.user._id, {
    amountInr: Number(amount),
    bankAccount,
    ifsc,
    accountName,
    upiId,
  })
  res.status(201).json(data)
}

export async function listPayments(req, res) {
  const { page = 1, limit = 10 } = req.query
  const data = await payment.getPayments(req.user._id, Number(page), Number(limit))
  res.json(data)
}
