const mongoose = require('mongoose');
const { ownerFields, actorSchema } = require('../procurement/common');

const materialIssueSchema = new mongoose.Schema(
  {
    ...ownerFields,
    issueNo: { type: String, required: true },
    date: { type: Date, default: Date.now, index: true },
    department: { type: String, default: '' },
    issuedTo: { type: String, default: '' },
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    itemCode: { type: String, default: '' },
    productName: { type: String, required: true },
    uom: { type: String, default: '' },
    quantity: { type: Number, required: true, min: 0.001 },
    rate: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },
    remarks: { type: String, default: '' },
    status: { type: String, enum: ['posted', 'cancelled'], default: 'posted' },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);

materialIssueSchema.index({ ownerType: 1, seller: 1, issueNo: 1 }, { unique: true });

module.exports = mongoose.models.MaterialIssue || mongoose.model('MaterialIssue', materialIssueSchema);
