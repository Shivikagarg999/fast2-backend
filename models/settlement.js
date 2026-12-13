const mongoose = require('mongoose');

// One weekly payout to one seller or driver: everything they earned on
// orders delivered in that week (Mon 00:00 – Sun 23:59 IST). Created by the
// Monday settlement run; the admin pays it outside the system (bank / UPI)
// and marks it paid with the transaction reference.
const settlementSchema = new mongoose.Schema({
  partyType: { type: String, enum: ['seller', 'driver'], required: true },
  partyId: { type: mongoose.Schema.Types.ObjectId, required: true, refPath: 'partyModel' },
  partyModel: { type: String, enum: ['Seller', 'Driver'], required: true },
  partyName: { type: String },

  periodStart: { type: Date, required: true }, // Monday 00:00 IST
  periodEnd: { type: Date, required: true },   // next Monday 00:00 IST (exclusive)
  weekLabel: { type: String },                  // e.g. "08 Dec – 14 Dec 2026"

  items: [{
    _id: false,
    ref: { type: mongoose.Schema.Types.ObjectId, required: true }, // SellerPayout or DriverEarning
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
    orderId: String,
    deliveredAt: Date,
    orderAmount: Number, // sellers: order value
    amount: { type: Number, required: true } // net payable for this item
  }],
  itemCount: { type: Number, default: 0 },

  // Sellers: order value and what was deducted from it.
  grossAmount: { type: Number, default: 0 },
  platformFee: { type: Number, default: 0 },
  gstOnPlatformFee: { type: Number, default: 0 },
  tdsDeduction: { type: Number, default: 0 },
  amount: { type: Number, required: true }, // net payable

  // Where to send the money, as it was when the settlement was made.
  payTo: {
    accountHolder: String,
    accountNumber: String,
    ifscCode: String,
    bankName: String,
    upiId: String,
    phone: String
  },

  status: { type: String, enum: ['pending', 'paid'], default: 'pending', index: true },
  paidAt: Date,
  paidBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  paymentMethod: { type: String, enum: ['bank_transfer', 'upi', 'cash'] },
  transactionId: String,
  notes: String
}, { timestamps: true });

// One settlement per person per week — makes the weekly run safe to repeat.
settlementSchema.index({ partyType: 1, partyId: 1, periodStart: 1 }, { unique: true });
settlementSchema.index({ periodStart: -1 });

module.exports = mongoose.model('Settlement', settlementSchema);
