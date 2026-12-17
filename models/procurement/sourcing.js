const mongoose = require('mongoose');
const { ownerFields, actorSchema, documentSchema } = require('./common');

// ─── Purchase Request / Indent ───────────────────────────────────────────────
const prItemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    itemCode: { type: String, default: '' },
    name: { type: String, required: true },
    hsnCode: { type: String, default: '' },
    uom: { type: String, default: '' },
    gstPercent: { type: Number, default: 0 },
    quantity: { type: Number, required: true, min: 0.001 },
    estimatedRate: { type: Number, default: 0 },
    specification: { type: String, default: '' },
  },
  { _id: true }
);

const purchaseRequestSchema = new mongoose.Schema(
  {
    ...ownerFields,
    prCode: { type: String, required: true },
    prDate: { type: Date, default: Date.now, index: true },
    requiredBy: { type: Date, default: null },
    priority: { type: String, enum: ['low', 'normal', 'urgent'], default: 'normal' },
    department: { type: String, default: '' },
    purpose: { type: String, default: '' },
    items: { type: [prItemSchema], default: [] },
    status: {
      type: String,
      enum: ['draft', 'pending_approval', 'approved', 'rejected', 'rfq_issued', 'ordered', 'cancelled'],
      default: 'draft',
      index: true,
    },
    requestedBy: { type: actorSchema, default: () => ({}) },
    approvedBy: { type: actorSchema, default: null },
    approvedAt: { type: Date, default: null },
    rejectReason: { type: String, default: '' },
    rfq: { type: mongoose.Schema.Types.ObjectId, ref: 'Rfq', default: null },
    rfqCode: { type: String, default: '' },
    purchaseOrder: { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', default: null },
    poCode: { type: String, default: '' },
    notes: { type: String, default: '' },
  },
  { timestamps: true }
);
purchaseRequestSchema.index({ ownerType: 1, seller: 1, prCode: 1 }, { unique: true });

// ─── RFQ + vendor quotations ─────────────────────────────────────────────────
const rfqItemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    itemCode: { type: String, default: '' },
    name: { type: String, required: true },
    hsnCode: { type: String, default: '' },
    uom: { type: String, default: '' },
    gstPercent: { type: Number, default: 0 },
    quantity: { type: Number, required: true, min: 0.001 },
    specification: { type: String, default: '' },
  },
  { _id: true }
);

const quoteLineSchema = new mongoose.Schema(
  {
    item: { type: mongoose.Schema.Types.ObjectId, required: true }, // rfq item _id
    available: { type: Boolean, default: true },
    rate: { type: Number, default: 0, min: 0 },
    discountPercent: { type: Number, default: 0 },
    gstPercent: { type: Number, default: 0 },
    amount: { type: Number, default: 0 }, // after discount, before GST
    taxAmount: { type: Number, default: 0 },
    gross: { type: Number, default: 0 },
    remark: { type: String, default: '' },
  },
  { _id: false }
);

const rfqVendorSchema = new mongoose.Schema(
  {
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
    vendorCode: { type: String, default: '' },
    vendorName: { type: String, default: '' },
    status: { type: String, enum: ['invited', 'quoted', 'declined'], default: 'invited' },
    quotation: {
      reference: { type: String, default: '' },
      date: { type: Date, default: null },
      validTill: { type: Date, default: null },
      deliveryDays: { type: Number, default: 0 },
      paymentTerms: { type: String, default: '' },
      freight: { type: Number, default: 0 },
      notes: { type: String, default: '' },
      lines: { type: [quoteLineSchema], default: [] },
      total: { type: Number, default: 0 }, // gross of quoted lines + freight
      complete: { type: Boolean, default: false }, // quotes every item
      documents: { type: [documentSchema], default: [] },
      receivedAt: { type: Date, default: null },
    },
  },
  { _id: true }
);

const rfqSchema = new mongoose.Schema(
  {
    ...ownerFields,
    rfqCode: { type: String, required: true },
    rfqDate: { type: Date, default: Date.now, index: true },
    closingDate: { type: Date, default: null },
    purchaseRequest: { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseRequest', default: null },
    prCode: { type: String, default: '' },
    items: { type: [rfqItemSchema], default: [] },
    vendors: { type: [rfqVendorSchema], default: [] },
    terms: { type: String, default: '' },
    notes: { type: String, default: '' },
    status: {
      type: String,
      enum: ['draft', 'sent', 'selection_pending', 'selected', 'ordered', 'cancelled'],
      default: 'draft',
      index: true,
    },
    sentAt: { type: Date, default: null },
    selection: {
      vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', default: null },
      vendorName: { type: String, default: '' },
      total: { type: Number, default: 0 },
      lowestTotal: { type: Number, default: 0 },
      reason: { type: String, default: '' },
      selectedBy: { type: actorSchema, default: null },
      selectedAt: { type: Date, default: null },
      status: { type: String, enum: ['', 'pending', 'approved', 'rejected'], default: '' },
      approvedBy: { type: actorSchema, default: null },
      approvedAt: { type: Date, default: null },
      rejectReason: { type: String, default: '' },
    },
    purchaseOrder: { type: mongoose.Schema.Types.ObjectId, ref: 'PurchaseOrder', default: null },
    poCode: { type: String, default: '' },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);
rfqSchema.index({ ownerType: 1, seller: 1, rfqCode: 1 }, { unique: true });

module.exports = {
  PurchaseRequest: mongoose.models.PurchaseRequest || mongoose.model('PurchaseRequest', purchaseRequestSchema),
  Rfq: mongoose.models.Rfq || mongoose.model('Rfq', rfqSchema),
};
