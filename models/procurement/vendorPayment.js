const mongoose = require('mongoose');
const { ownerFields, actorSchema } = require('./common');

const vendorPaymentSchema = new mongoose.Schema(
  {
    ...ownerFields,
    paymentCode: { type: String, required: true },
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    vendorName: { type: String, default: '' },
    date: { type: Date, default: Date.now, index: true },
    amount: { type: Number, required: true, min: 0.01 },
    mode: { type: String, enum: ['bank_transfer', 'upi', 'cheque', 'cash', 'card', 'other'], default: 'bank_transfer' },
    reference: { type: String, default: '' }, // UTR / cheque no.
    channel: { type: String, enum: ['bank', 'cash'], default: 'bank', index: true },
    deductions: [
      {
        _id: false,
        type: { type: String, enum: ['tds', 'discount', 'other'], default: 'tds' },
        amount: { type: Number, min: 0 },
        note: { type: String, default: '' },
      },
    ],
    deductionAmount: { type: Number, default: 0 }, // settles bills but is not paid out (e.g. TDS)
    bankAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'BankAccount', default: null, index: true },
    bankAccountName: { type: String, default: '' },
    // How the amount was settled against GRN bills; any remainder is an advance
    allocations: [
      {
        _id: false,
        grn: { type: mongoose.Schema.Types.ObjectId, ref: 'GoodsReceipt' },
        grnCode: String,
        amount: Number,
      },
    ],
    unallocatedAmount: { type: Number, default: 0 },
    status: { type: String, enum: ['posted', 'cancelled'], default: 'posted', index: true },
    reconciled: { type: Boolean, default: false },
    reconciledDate: { type: Date, default: null },
    notes: { type: String, default: '' },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);

vendorPaymentSchema.index({ ownerType: 1, seller: 1, paymentCode: 1 }, { unique: true });

module.exports = mongoose.models.VendorPayment || mongoose.model('VendorPayment', vendorPaymentSchema);
