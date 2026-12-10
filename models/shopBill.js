const mongoose = require('mongoose');
const { lineItemSchema, paymentSchema, actorSchema } = require('./shopBillingLineItem');

// A shop's own counter/offline sale invoice. Deliberately separate from the GMKart
// Order collection so these never appear in GMKart billing, payouts or reports.
const shopBillSchema = new mongoose.Schema(
  {
    shop: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true, index: true },
    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', default: null },
    billNumber: { type: String, required: true },
    billDate: { type: Date, default: Date.now, index: true },
    customer: {
      name: { type: String, default: 'Walk-in Customer' },
      phone: { type: String, default: '' },
      address: { type: String, default: '' },
      gstin: { type: String, default: '' },
    },
    items: { type: [lineItemSchema], default: [] },
    pricesIncludeTax: { type: Boolean, default: true },
    interState: { type: Boolean, default: false },
    subtotal: { type: Number, default: 0 },
    discountTotal: { type: Number, default: 0 },
    taxTotal: { type: Number, default: 0 },
    cgst: { type: Number, default: 0 },
    sgst: { type: Number, default: 0 },
    igst: { type: Number, default: 0 },
    roundOff: { type: Number, default: 0 },
    grandTotal: { type: Number, default: 0 },
    amountPaid: { type: Number, default: 0 },
    balance: { type: Number, default: 0 },
    paymentStatus: { type: String, enum: ['paid', 'partial', 'unpaid'], default: 'paid', index: true },
    payments: { type: [paymentSchema], default: [] },
    notes: { type: String, default: '' },
    status: { type: String, enum: ['active', 'cancelled'], default: 'active', index: true },
    cancelReason: { type: String, default: '' },
    cancelledAt: { type: Date, default: null },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);

shopBillSchema.index({ shop: 1, billNumber: 1 }, { unique: true });
shopBillSchema.index({ shop: 1, billDate: -1 });

module.exports = mongoose.models.ShopBill || mongoose.model('ShopBill', shopBillSchema);
