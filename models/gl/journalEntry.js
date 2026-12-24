const mongoose = require('mongoose');
const { ownerFields, actorSchema } = require('../procurement/common');

const journalLineSchema = new mongoose.Schema(
  {
    account: { type: mongoose.Schema.Types.ObjectId, ref: 'GlAccount', required: true },
    accountCode: { type: String, default: '' },
    accountName: { type: String, default: '' },
    debit: { type: Number, default: 0, min: 0 },
    credit: { type: Number, default: 0, min: 0 },
    partyName: { type: String, default: '' },
    note: { type: String, default: '' },
  },
  { _id: false }
);

const glJournalEntrySchema = new mongoose.Schema(
  {
    ...ownerFields,
    voucherNo: { type: String, required: true },
    voucherType: {
      type: String,
      enum: ['journal', 'contra', 'payment', 'receipt', 'purchase', 'sales', 'debit_note', 'credit_note'],
      default: 'journal',
      index: true,
    },
    date: { type: Date, default: Date.now, index: true },
    refNo: { type: String, default: '' },
    narration: { type: String, default: '' },
    costCentre: {
      id: { type: String, default: '' },
      code: { type: String, default: '' },
      name: { type: String, default: '' },
      kind: { type: String, default: '' },
    },
    lines: { type: [journalLineSchema], default: [] },
    totalDebit: { type: Number, default: 0 },
    totalCredit: { type: Number, default: 0 },
    status: { type: String, enum: ['posted', 'cancelled'], default: 'posted', index: true },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);

glJournalEntrySchema.index({ ownerType: 1, seller: 1, voucherNo: 1 }, { unique: true });

module.exports = mongoose.models.GlJournalEntry || mongoose.model('GlJournalEntry', glJournalEntrySchema);
