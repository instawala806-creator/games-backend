import mongoose from 'mongoose'

const paymentSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['deposit', 'withdrawal'], required: true },
    status: { type: String, enum: ['pending', 'completed', 'failed', 'rejected'], default: 'pending' },
    amountInr: { type: Number, required: true }, // real INR amount
    coins: { type: Number, required: true },     // coins equivalent (1 INR = 1 coin)

    // Deposit: Razorpay fields
    razorpayOrderId: { type: String },
    razorpayPaymentId: { type: String },
    razorpaySignature: { type: String },

    // Withdrawal: bank details
    bankAccount: { type: String },
    ifsc: { type: String },
    accountName: { type: String },
    upiId: { type: String },

    // Admin action
    adminNote: { type: String },
    resolvedAt: { type: Date },
  },
  { timestamps: true },
)

paymentSchema.index({ user: 1, createdAt: -1 })
paymentSchema.index({ status: 1, type: 1 })

export const Payment = mongoose.model('Payment', paymentSchema)
