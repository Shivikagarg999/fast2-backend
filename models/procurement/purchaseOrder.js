const mongoose = require('mongoose');
const { ownerFields, actorSchema, documentSchema, otherChargeSchema, totalsFields } = require('./common');

const poItemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null },
    itemCode: { type: String, default: '' },
    name: { type: String, required: true, trim: true },
    hsnCode: { type: String, default: '' },
    uom: { type: String, default: '' },
    specification: { type: String, default: '' },
    quantity: { type: Number, required: true, min: 0 },
    rate: { type: Number, required: true, min: 0 },
    discountPercent: { type: Number, default: 0, min: 0 },
    discountAmount: { type: Number, default: 0, min: 0 },
    amount: { type: Number, default: 0 }, // qty x rate
    afterDiscountAmount: { type: Number, default: 0 },
    gstPercent: { type: Number, default: 0, min: 0 },
    taxAmount: { type: Number, default: 0 },
    grossAmount: { type: Number, default: 0 },
    receivedQty: { type: Number, default: 0 },
    rejectedQty: { type: Number, default: 0 },
    shortClosedQty: { type: Number, default: 0 },
  },
  { _id: true }
);

const purchaseOrderSchema = new mongoose.Schema(
  {
    ...ownerFields,
    poCode: { type: String, required: true },
    poType: { type: String, enum: ['goods', 'service', 'asset'], default: 'goods' },
    purchaseRequest: { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseRequest', default: null },
    prCode: { type: String, default: '' },
    rfq: { type: mongoose.Schema.Types.ObjectId, ref: 'Rfq', default: null },
    rfqCode: { type: String, default: '' },
    poDate: { type: Date, default: Date.now, index: true },
    validTill: { type: Date, default: null },
    expectedDelivery: { type: Date, default: null },
    category: { type: mongoose.Schema.Types.ObjectId, ref: 'Category', default: null },
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    vendorSnapshot: {
      vendorCode: String,
      name: String,
      gstin: String,
      state: String,
      address: String,
      email: String,
      phone: String,
    },
    deliverTo: {
      shop: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', default: null },
      name: { type: String, default: '' },
      address: { type: String, default: '' },
      state: { type: String, default: '' },
      gstin: { type: String, default: '' },
    },
    interState: { type: Boolean, default: false },
    currency: { type: String, default: 'INR' },
    paymentTerms: { type: String, default: '' },
    items: { type: [poItemSchema], default: [] },
    otherCharges: { type: [otherChargeSchema], default: [] },
    ...totalsFields,
    status: {
      type: String,
      enum: ['draft', 'pending_approval', 'approved', 'partially_received', 'received', 'completed', 'closed', 'cancelled'],
      default: 'draft',
      index: true,
    },
    version: { type: Number, default: 1 },
    approvedBy: { type: actorSchema, default: null },
    approvedAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    closeReason: { type: String, default: '' },
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, default: '' },
    terms: { type: String, default: '' },
    notes: { type: String, default: '' },
    documents: { type: [documentSchema], default: [] },
    createdBy: { type: actorSchema, default: () => ({}) },
    updatedBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);

purchaseOrderSchema.index({ ownerType: 1, seller: 1, poCode: 1 }, { unique: true });
purchaseOrderSchema.index({ ownerType: 1, seller: 1, poDate: -1 });

module.exports = mongoose.models.PurchaseOrder || mongoose.model('PurchaseOrder', purchaseOrderSchema);
