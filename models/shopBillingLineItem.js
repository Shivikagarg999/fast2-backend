const mongoose = require('mongoose');

// Shared sub-schemas for a shop's own (non-GMKart) billing documents.
const lineItemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null },
    name: { type: String, required: true, trim: true },
    hsnCode: { type: String, default: '' },
    unit: { type: String, default: '' },
    quantity: { type: Number, required: true, min: 0 },
    rate: { type: Number, required: true, min: 0 },
    discount: { type: Number, default: 0, min: 0 },
    gstPercent: { type: Number, default: 0, min: 0 },
    taxableValue: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
  },
  { _id: false }
);

const paymentSchema = new mongoose.Schema(
  {
    amount: { type: Number, required: true, min: 0 },
    mode: { type: String, enum: ['cash', 'upi', 'card', 'bank_transfer', 'other'], default: 'cash' },
    date: { type: Date, default: Date.now },
    note: { type: String, default: '' },
  },
  { _id: true }
);

const actorSchema = new mongoose.Schema(
  {
    role: { type: String, default: 'seller' },
    id: { type: mongoose.Schema.Types.ObjectId, default: null },
    name: { type: String, default: '' },
  },
  { _id: false }
);

module.exports = { lineItemSchema, paymentSchema, actorSchema };
