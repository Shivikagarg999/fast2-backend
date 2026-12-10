const mongoose = require('mongoose');

const erpSettingsSchema = new mongoose.Schema(
  {
    scopeKey: {
      type: String,
      required: true,
      unique: true,
    },
    ownerRole: {
      type: String,
      enum: ['global', 'seller'],
      default: 'global',
    },
    seller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Seller',
      default: null,
    },
    slaThresholds: {
      pendingMinutes: { type: Number, default: 15 },
      confirmedMinutes: { type: Number, default: 30 },
      processingMinutes: { type: Number, default: 120 },
      driverAssignMinutes: { type: Number, default: 20 },
    },
    alerts: {
      lowStockDigestEnabled: { type: Boolean, default: true },
      slaPushEnabled: { type: Boolean, default: true },
      defaultLowStockThreshold: { type: Number, default: 10 },
      digestEmail: { type: String, default: '' },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('ErpSettings', erpSettingsSchema);
