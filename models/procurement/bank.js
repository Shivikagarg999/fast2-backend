const mongoose = require('mongoose');
const { ownerFields, actorSchema } = require('./common');

// Bank / cash / UPI accounts that vendor payments are made from
const bankAccountSchema = new mongoose.Schema(
  {
    ...ownerFields,
    name: { type: String, required: true, trim: true }, // e.g. "HDFC Current A/c"
    type: { type: String, enum: ['bank', 'cash', 'upi'], default: 'bank' },
    bankName: { type: String, default: '' },
    accountNumber: { type: String, default: '' },
    ifsc: { type: String, default: '', uppercase: true },
    branch: { type: String, default: '' },
    openingBalance: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);
bankAccountSchema.index({ ownerType: 1, seller: 1, name: 1 }, { unique: true });

// Manual money in / out (deposit, withdrawal, customer money banked, transfer legs)
const bankEntrySchema = new mongoose.Schema(
  {
    ...ownerFields,
    account: { type: mongoose.Schema.Types.ObjectId, ref: 'BankAccount', required: true, index: true },
    direction: { type: String, enum: ['in', 'out'], required: true },
    amount: { type: Number, required: true, min: 0.01 },
    date: { type: Date, default: Date.now, index: true },
    category: { type: String, enum: ['customer_receipt', 'deposit', 'withdrawal', 'transfer', 'expense', 'other'], default: 'other' },
    party: { type: String, default: '' },
    reference: { type: String, default: '' },
    notes: { type: String, default: '' },
    transferId: { type: mongoose.Schema.Types.ObjectId, default: null },
    status: { type: String, enum: ['posted', 'cancelled'], default: 'posted' },
    reconciled: { type: Boolean, default: false },
    reconciledDate: { type: Date, default: null },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);

module.exports = {
  BankAccount: mongoose.models.BankAccount || mongoose.model('BankAccount', bankAccountSchema),
  BankEntry: mongoose.models.BankEntry || mongoose.model('BankEntry', bankEntrySchema),
};
