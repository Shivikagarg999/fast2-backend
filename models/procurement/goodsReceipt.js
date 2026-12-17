const mongoose = require('mongoose');
const { ownerFields, actorSchema, documentSchema, otherChargeSchema, totalsFields } = require('./common');

const grnItemSchema = new mongoose.Schema(
  {
    poItem: { type: mongoose.Schema.Types.ObjectId, default: null },
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null },
    itemCode: { type: String, default: '' },
    name: { type: String, required: true },
    hsnCode: { type: String, default: '' },
    uom: { type: String, default: '' },
    orderedQty: { type: Number, default: 0 },
    receivedQty: { type: Number, default: 0, min: 0 },
    acceptedQty: { type: Number, default: 0, min: 0 },
    rejectedQty: { type: Number, default: 0, min: 0 },
    rejectReason: { type: String, default: '' },
    batchNo: { type: String, default: '' },
    expiryDate: { type: Date, default: null },
    rate: { type: Number, default: 0, min: 0 },
    discountPercent: { type: Number, default: 0 },
    discountAmount: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },
    afterDiscountAmount: { type: Number, default: 0 },
    gstPercent: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    grossAmount: { type: Number, default: 0 },
    unitCost: { type: Number, default: 0 }, // landed cost per unit, ex-GST
    returnedQty: { type: Number, default: 0 }, // sent back via purchase returns
  },
  { _id: true }
);

const grnPaymentSchema = new mongoose.Schema(
  {
    payment: { type: mongoose.Schema.Types.ObjectId, ref: 'VendorPayment' },
    paymentCode: String,
    amount: Number,
    date: Date,
  },
  { _id: false }
);

// Goods Receipt Note: what actually arrived against a PO. It is also the
// vendor's bill — accepted qty is what we owe for.
const goodsReceiptSchema = new mongoose.Schema(
  {
    ...ownerFields,
    grnCode: { type: String, required: true },
    purchaseOrder: { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', default: null, index: true },
    poCode: { type: String, default: '' },
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    vendorName: { type: String, default: '' },
    receivedDate: { type: Date, default: Date.now, index: true },
    vendorInvoiceNumber: { type: String, default: '' },
    vendorInvoiceDate: { type: Date, default: null },
    vendorInvoiceAmount: { type: Number, default: null },
    qcStatus: { type: String, enum: ['passed', 'partial', 'failed'], default: 'passed' },
    qcRemarks: { type: String, default: '' },
    // 3-way match: PO vs goods received vs vendor invoice
    matching: {
      status: { type: String, enum: ['na', 'matched', 'mismatch', 'approved'], default: 'na' },
      issues: { type: [String], default: [] },
      checkedAt: { type: Date, default: null },
      overrideReason: { type: String, default: '' },
      overrideBy: { type: actorSchema, default: null },
    },
    dueDate: { type: Date, default: null, index: true },
    interState: { type: Boolean, default: false },
    items: { type: [grnItemSchema], default: [] },
    otherCharges: { type: [otherChargeSchema], default: [] },
    ...totalsFields,
    amountPaid: { type: Number, default: 0 },
    returnedAmount: { type: Number, default: 0 }, // debit notes adjusted against this bill
    balance: { type: Number, default: 0 },
    paymentStatus: { type: String, enum: ['unpaid', 'partial', 'paid'], default: 'unpaid', index: true },
    payments: { type: [grnPaymentSchema], default: [] },
    status: { type: String, enum: ['posted', 'cancelled'], default: 'posted', index: true },
    stockUpdated: { type: Boolean, default: true },
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, default: '' },
    notes: { type: String, default: '' },
    documents: { type: [documentSchema], default: [] },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);

goodsReceiptSchema.index({ ownerType: 1, seller: 1, grnCode: 1 }, { unique: true });

module.exports = mongoose.models.GoodsReceipt || mongoose.model('GoodsReceipt', goodsReceiptSchema);
