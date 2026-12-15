const mongoose = require('mongoose');
const { ownerFields, actorSchema } = require('./common');

// Company Master: one profile per owner (GMKart central, or a seller's business)
const companySchema = new mongoose.Schema(
  {
    ...ownerFields,
    legalName: { type: String, default: '' },
    tradeName: { type: String, default: '' },
    gstin: { type: String, default: '', uppercase: true, trim: true },
    pan: { type: String, default: '', uppercase: true, trim: true },
    cin: { type: String, default: '', uppercase: true, trim: true },
    tan: { type: String, default: '', uppercase: true, trim: true },
    fssai: { type: String, default: '' },
    msmeNumber: { type: String, default: '' },
    address: {
      line: { type: String, default: '' },
      city: { type: String, default: '' },
      state: { type: String, default: '' },
      pincode: { type: String, default: '' },
    },
    phone: { type: String, default: '' },
    email: { type: String, default: '' },
    website: { type: String, default: '' },
    logoUrl: { type: String, default: '' },
    bank: {
      bankName: { type: String, default: '' },
      accountNumber: { type: String, default: '' },
      accountName: { type: String, default: '' },
      ifsc: { type: String, default: '', uppercase: true },
      branch: { type: String, default: '' },
    },
    financialYearStartMonth: { type: Number, default: 4, min: 1, max: 12 },
    poTerms: { type: String, default: '' },
    updatedBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);
companySchema.index({ ownerType: 1, seller: 1 }, { unique: true });

// HSN (goods) / SAC (services) codes with their GST rate
const hsnSchema = new mongoose.Schema(
  {
    ...ownerFields,
    kind: { type: String, enum: ['HSN', 'SAC'], default: 'HSN' },
    code: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    gstPercent: { type: Number, default: 0, min: 0 },
    cessPercent: { type: Number, default: 0, min: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);
hsnSchema.index({ ownerType: 1, seller: 1, code: 1 }, { unique: true });

// Units of measure
const uomSchema = new mongoose.Schema(
  {
    ...ownerFields,
    code: { type: String, required: true, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true },
    uqc: { type: String, default: '', uppercase: true }, // GST unit quantity code
    category: { type: String, enum: ['count', 'weight', 'volume', 'length', 'area', 'other'], default: 'count' },
    decimals: { type: Number, default: 0, min: 0, max: 3 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);
uomSchema.index({ ownerType: 1, seller: 1, code: 1 }, { unique: true });

// GST rate slabs
const gstSchema = new mongoose.Schema(
  {
    ...ownerFields,
    name: { type: String, required: true, trim: true },
    rate: { type: Number, required: true, min: 0 },
    cessPercent: { type: Number, default: 0, min: 0 },
    description: { type: String, default: '' },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);
gstSchema.index({ ownerType: 1, seller: 1, rate: 1, cessPercent: 1 }, { unique: true });

module.exports = {
  CompanyProfile: mongoose.models.CompanyProfile || mongoose.model('CompanyProfile', companySchema),
  HsnSac: mongoose.models.HsnSac || mongoose.model('HsnSac', hsnSchema),
  Uom: mongoose.models.Uom || mongoose.model('Uom', uomSchema),
  GstRate: mongoose.models.GstRate || mongoose.model('GstRate', gstSchema),
};
