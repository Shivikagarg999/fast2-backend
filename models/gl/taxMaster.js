const mongoose = require('mongoose');
const { ownerFields, actorSchema } = require('../procurement/common');

const taxMasterSchema = new mongoose.Schema(
  {
    ...ownerFields,
    name: { type: String, required: true, trim: true },
    taxType: { type: String, enum: ['gst', 'tds', 'tcs', 'cess', 'other'], default: 'gst' },
    rate: { type: Number, default: 0, min: 0 },
    dependedOn: { type: String, default: '' },
    glAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'GlAccount', default: null },
    glName: { type: String, default: '' },
    isActive: { type: Boolean, default: true },
    createdBy: { type: actorSchema, default: () => ({}) },
    approvedBy: { type: String, default: '' },
  },
  { timestamps: true }
);

taxMasterSchema.index({ ownerType: 1, seller: 1, name: 1 }, { unique: true });

module.exports = mongoose.models.TaxMaster || mongoose.model('TaxMaster', taxMasterSchema);
