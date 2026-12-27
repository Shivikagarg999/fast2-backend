const mongoose = require('mongoose');
const { ownerFields, actorSchema } = require('./procurement/common');

const erpAuditLogSchema = new mongoose.Schema(
  {
    ...ownerFields,
    module: {
      type: String,
      enum: ['gl', 'procurement', 'billing', 'inventory', 'orders'],
      required: true,
      index: true,
    },
    entity: { type: String, required: true },
    entityId: { type: String, default: '' },
    entryNo: { type: String, default: '' },
    action: {
      type: String,
      enum: ['create', 'update', 'delete', 'cancel', 'approve'],
      required: true,
      index: true,
    },
    label: { type: String, default: '' },
    details: { type: mongoose.Schema.Types.Mixed, default: null },
    actor: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

erpAuditLogSchema.index({ ownerType: 1, seller: 1, createdAt: -1 });

module.exports = mongoose.models.ErpAuditLog || mongoose.model('ErpAuditLog', erpAuditLogSchema);
