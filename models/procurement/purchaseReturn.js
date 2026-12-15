const mongoose = require('mongoose');
const { ownerFields, actorSchema, totalsFields } = require('./common');

const returnItemSchema = new mongoose.Schema(
  {
    grnItem: { type: mongoose.Schema.Types.ObjectId, default: null },
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null },
    name: { type: String, required: true },
    hsnCode: { type: String, default: '' },
    uom: { type: String, default: '' },
    quantity: { type: Number, required: true, min: 0 },
    rate: { type: Number, default: 0 },
    discountPercent: { type: Number, default: 0 },
    discountAmount: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },
    afterDiscountAmount: { type: Number, default: 0 },
    gstPercent: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    grossAmount: { type: Number, default: 0 },
    reason: { type: String, default: '' },
  },
  { _id: true }
);

// Goods sent back to the vendor (debit note). Reduces stock and what we owe.
const purchaseReturnSchema = new mongoose.Schema(
  {
    ...ownerFields,
    returnCode: { type: String, required: true },
    grn: { type: mongoose.Schema.Types.ObjectId, ref: 'GoodsReceipt', required: true, index: true },
    grnCode: { type: String, default: '' },
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    vendorName: { type: String, default: '' },
    returnDate: { type: Date, default: Date.now, index: true },
    debitNoteNumber: { type: String, default: '' },
    interState: { type: Boolean, default: false },
    items: { type: [returnItemSchema], default: [] },
    ...totalsFields,
    adjustedAgainstBill: { type: Number, default: 0 }, // taken off the GRN's unpaid balance
    vendorCredit: { type: Number, default: 0 },        // rest: vendor owes us / adjusts later
    status: { type: String, enum: ['posted', 'cancelled'], default: 'posted', index: true },
    notes: { type: String, default: '' },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);
purchaseReturnSchema.index({ ownerType: 1, seller: 1, returnCode: 1 }, { unique: true });

module.exports = mongoose.models.PurchaseReturn || mongoose.model('PurchaseReturn', purchaseReturnSchema);
