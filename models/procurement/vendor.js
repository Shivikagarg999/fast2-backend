const mongoose = require('mongoose');
const { ownerFields, actorSchema, documentSchema } = require('./common');

const addressSchema = new mongoose.Schema(
  {
    addressType: { type: String, enum: ['office', 'billing', 'shipping', 'warehouse', 'factory', 'other'], default: 'office' },
    title: { type: String, default: '' },
    gstin: { type: String, default: '', uppercase: true, trim: true },
    line: { type: String, default: '' },
    city: { type: String, default: '' },
    state: { type: String, default: '' },
    pincode: { type: String, default: '' },
    taxCategory: { type: String, enum: ['registered', 'unregistered', 'composition', 'sez', 'overseas'], default: 'registered' },
    isDefault: { type: Boolean, default: false },
  },
  { _id: true }
);

const contactSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true, trim: true },
    designation: { type: String, default: '' },
    email: { type: String, default: '', trim: true, lowercase: true },
    phone: { type: String, default: '' },
    hasWhatsapp: { type: Boolean, default: false },
  },
  { _id: true }
);

const bankSchema = new mongoose.Schema(
  {
    bankName: { type: String, default: '' },
    accountNumber: { type: String, default: '' },
    accountName: { type: String, default: '' },
    branch: { type: String, default: '' },
    ifsc: { type: String, default: '', uppercase: true, trim: true },
    swift: { type: String, default: '', uppercase: true, trim: true },
    isPrimary: { type: Boolean, default: false },
  },
  { _id: true }
);

const vendorSchema = new mongoose.Schema(
  {
    ...ownerFields,
    vendorCode: { type: String, required: true },
    // 1. Vendor details
    activity: { type: String, enum: ['goods', 'service', 'both'], default: 'goods' },
    taxType: { type: String, enum: ['registered', 'unregistered', 'composition', 'sez', 'overseas'], default: 'registered' },
    currency: { type: String, default: 'INR' },
    status: { type: String, enum: ['running', 'on_hold', 'blocked', 'inactive'], default: 'running', index: true },
    name: { type: String, required: true, trim: true },
    chequeName: { type: String, default: '' },
    alias: { type: String, default: '' },
    pan: { type: String, default: '', uppercase: true, trim: true },
    cin: { type: String, default: '', uppercase: true, trim: true },
    gstin: { type: String, default: '', uppercase: true, trim: true },
    state: { type: String, default: '' },
    creditDays: { type: Number, default: 0, min: 0 },
    msme: {
      registered: { type: Boolean, default: false },
      number: { type: String, default: '' },
      category: { type: String, enum: ['', 'micro', 'small', 'medium'], default: '' },
    },
    // 2. Address & contacts
    addresses: { type: [addressSchema], default: [] },
    contacts: { type: [contactSchema], default: [] },
    // 3. Account
    account: {
      glName: { type: String, default: 'Creditors for Goods' },
      parentAccount: { type: String, default: 'Sundry Creditors' },
      accountType: { type: String, default: 'Payable' },
    },
    bankAccounts: { type: [bankSchema], default: [] },
    // 4. What they supply
    categories: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Category' }],
    // Money owed to the vendor before using this system (+ we owe them)
    openingBalance: { type: Number, default: 0 },
    documents: { type: [documentSchema], default: [] },
    notes: { type: String, default: '' },
    createdBy: { type: actorSchema, default: () => ({}) },
    updatedBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);

vendorSchema.index({ ownerType: 1, seller: 1, vendorCode: 1 }, { unique: true });
vendorSchema.index({ ownerType: 1, seller: 1, name: 1 });

module.exports = mongoose.models.Vendor || mongoose.model('Vendor', vendorSchema);
