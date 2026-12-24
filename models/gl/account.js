const mongoose = require('mongoose');
const { ownerFields, actorSchema } = require('../procurement/common');

const glAccountSchema = new mongoose.Schema(
  {
    ...ownerFields,
    code: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    group: {
      type: String,
      enum: ['asset', 'liability', 'equity', 'income', 'expense'],
      required: true,
      index: true,
    },
    subGroup: { type: String, default: '', trim: true },
    openingBalance: { type: Number, default: 0 },
    openingType: { type: String, enum: ['Dr', 'Cr'], default: 'Dr' },
    description: { type: String, default: '' },
    isSystem: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);

glAccountSchema.index({ ownerType: 1, seller: 1, code: 1 }, { unique: true });

module.exports = mongoose.models.GlAccount || mongoose.model('GlAccount', glAccountSchema);
