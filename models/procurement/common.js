const mongoose = require('mongoose');

// Who owns a procurement record: GMKart central (admin) or one seller.
const ownerFields = {
  ownerType: { type: String, enum: ['admin', 'seller'], required: true, index: true },
  seller: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', default: null, index: true },
};

const actorSchema = new mongoose.Schema(
  {
    role: { type: String, default: '' },
    id: { type: mongoose.Schema.Types.ObjectId, default: null },
    name: { type: String, default: '' },
  },
  { _id: false }
);

const documentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    url: { type: String, required: true },
    fileName: { type: String, default: '' },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

// Freight, loading, packing etc. on a PO or GRN
const otherChargeSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    sacCode: { type: String, default: '' },
    amount: { type: Number, default: 0, min: 0 },
    gstPercent: { type: Number, default: 0, min: 0 },
    taxAmount: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
  },
  { _id: true }
);

const totalsFields = {
  basicAmount: { type: Number, default: 0 },
  discountAmount: { type: Number, default: 0 },
  afterDiscountAmount: { type: Number, default: 0 },
  otherChargesAmount: { type: Number, default: 0 },
  taxAmount: { type: Number, default: 0 },
  cgst: { type: Number, default: 0 },
  sgst: { type: Number, default: 0 },
  igst: { type: Number, default: 0 },
  roundOff: { type: Number, default: 0 },
  netAmount: { type: Number, default: 0 },
};

// Per-owner running numbers (VM-, PO-, GRN-, VP-)
const counterSchema = new mongoose.Schema({
  ownerKey: { type: String, required: true },
  key: { type: String, required: true },
  seq: { type: Number, default: 0 },
});
counterSchema.index({ ownerKey: 1, key: 1 }, { unique: true });
counterSchema.statics.next = async function next(ownerKey, key) {
  const doc = await this.findOneAndUpdate(
    { ownerKey, key },
    { $inc: { seq: 1 } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  return doc.seq;
};
const ProcurementCounter =
  mongoose.models.ProcurementCounter || mongoose.model('ProcurementCounter', counterSchema);

module.exports = { ownerFields, actorSchema, documentSchema, otherChargeSchema, totalsFields, ProcurementCounter };
