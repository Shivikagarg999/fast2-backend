const mongoose = require('mongoose');
const { lineItemSchema, paymentSchema, actorSchema } = require('./shopBillingLineItem');

const shopPurchaseSchema = new mongoose.Schema(
  {
    shop: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true, index: true },
    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', default: null },
    purchaseNumber: { type: String, required: true },
    supplierInvoiceNumber: { type: String, default: '' },
    purchaseDate: { type: Date, default: Date.now, index: true },
    supplier: {
      name: { type: String, required: true },
      phone: { type: String, default: '' },
      address: { type: String, default: '' },
      gstin: { type: String, default: '' },
    },
    items: { type: [lineItemSchema], default: [] },
    pricesIncludeTax: { type: Boolean, default: false },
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
    paymentStatus: { type: String, enum: ['paid', 'partial', 'unpaid'], default: 'unpaid', index: true },
    payments: { type: [paymentSchema], default: [] },
    stockUpdated: { type: Boolean, default: true },
    notes: { type: String, default: '' },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);

shopPurchaseSchema.index({ shop: 1, purchaseNumber: 1 }, { unique: true });
shopPurchaseSchema.index({ shop: 1, purchaseDate: -1 });

module.exports = mongoose.models.ShopPurchase || mongoose.model('ShopPurchase', shopPurchaseSchema);
