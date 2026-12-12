import Razorpay from 'razorpay'
import { createHmac } from 'node:crypto'
import { env } from '../config/env.js'
import { Payment } from '../models/Payment.js'
import { User } from '../models/User.js'
import { Transaction } from '../models/Transaction.js'

let _rzp = null
const rzp = () => (_rzp ??= new Razorpay({ key_id: env.RAZORPAY_KEY_ID, key_secret: env.RAZORPAY_KEY_SECRET }))

// 1 INR = 1 coin
const inrToCoins = (inr) => Math.floor(inr)
const MIN_DEPOSIT = 100    // ₹100
const MAX_DEPOSIT = 100000 // ₹1,00,000
const MIN_WITHDRAW = 500   // ₹500

export async function createDepositOrder(userId, amountInr) {
  if (amountInr < MIN_DEPOSIT || amountInr > MAX_DEPOSIT)
    throw Object.assign(new Error(`Deposit must be between ₹${MIN_DEPOSIT} and ₹${MAX_DEPOSIT}.`), { code: 'INVALID_AMOUNT' })

  const order = await rzp().orders.create({
    amount: amountInr * 100, // paise
    currency: 'INR',
    receipt: `dep_${userId}_${Date.now()}`,
  })

  const payment = await Payment.create({
    user: userId,
    type: 'deposit',
    status: 'pending',
    amountInr,
    coins: inrToCoins(amountInr),
    razorpayOrderId: order.id,
  })

  return { orderId: order.id, amount: order.amount, currency: order.currency, paymentId: payment._id }
}

export async function verifyDeposit(userId, { razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
  const payment = await Payment.findOne({ razorpayOrderId, user: userId, type: 'deposit', status: 'pending' })
  if (!payment) throw Object.assign(new Error('Order not found.'), { code: 'NOT_FOUND' })

  // Verify signature
  const expected = createHmac('sha256', env.RAZORPAY_KEY_SECRET)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex')
  if (expected !== razorpaySignature)
    throw Object.assign(new Error('Payment verification failed.'), { code: 'INVALID_SIGNATURE' })

  // Credit coins
  const user = await User.findByIdAndUpdate(
    userId,
    { $inc: { balance: payment.coins } },
    { new: true },
  )

  await Transaction.create({
    user: userId,
    type: 'deposit',
    amount: payment.coins,
    balanceAfter: user.balance,
    note: `Razorpay ${razorpayPaymentId}`,
  })

  payment.status = 'completed'
  payment.razorpayPaymentId = razorpayPaymentId
  payment.razorpaySignature = razorpaySignature
  payment.resolvedAt = new Date()
  await payment.save()

  return { coins: payment.coins, balance: user.balance }
}

export async function createWithdrawal(userId, { amountInr, bankAccount, ifsc, accountName, upiId }) {
  if (amountInr < MIN_WITHDRAW)
    throw Object.assign(new Error(`Minimum withdrawal is ₹${MIN_WITHDRAW}.`), { code: 'INVALID_AMOUNT' })
  if (!upiId && !(bankAccount && ifsc && accountName))
    throw Object.assign(new Error('Provide UPI ID or bank account details.'), { code: 'MISSING_DETAILS' })

  const coins = inrToCoins(amountInr)
  const user = await User.findById(userId)
  if (user.balance < coins)
    throw Object.assign(new Error('Insufficient balance.'), { code: 'INSUFFICIENT_BALANCE' })

  // Deduct coins immediately, hold pending admin approval
  const updated = await User.findByIdAndUpdate(userId, { $inc: { balance: -coins } }, { new: true })

  await Transaction.create({
    user: userId,
    type: 'withdrawal',
    amount: -coins,
    balanceAfter: updated.balance,
    note: `Withdrawal request ₹${amountInr}`,
  })

  const payment = await Payment.create({
    user: userId,
    type: 'withdrawal',
    status: 'pending',
    amountInr,
    coins,
    bankAccount: bankAccount || null,
    ifsc: ifsc || null,
    accountName: accountName || null,
    upiId: upiId || null,
  })

  return { paymentId: payment._id, coins, balance: updated.balance }
}

export async function getPayments(userId, page = 1, limit = 10) {
  const filter = { user: userId }
  const [items, total] = await Promise.all([
    Payment.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Payment.countDocuments(filter),
  ])
  return { payments: items, total, page, limit }
}
