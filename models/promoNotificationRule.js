const mongoose = require('mongoose');

const promoNotificationRuleSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      enum: ['free_delivery', 'wallet_balance', 'coupon_offer'],
      required: true,
      unique: true
    },
    label: {
      type: String,
      required: true
    },
    description: {
      type: String,
      default: ''
    },
    isEnabled: {
      type: Boolean,
      default: false
    },
    title: {
      type: String,
      required: true,
      maxlength: 80
    },
    body: {
      type: String,
      required: true,
      maxlength: 300
    },
    // 24-hr IST "HH:mm" when the automated daily sweep fires this rule
    scheduledTime: {
      type: String,
      default: '11:00'
    },
    // Minimum days before sending the same nudge to the same customer again
    cooldownDays: {
      type: Number,
      default: 3,
      min: 0,
      max: 60
    },
    // For wallet_balance: only target users with wallet >= minWalletAmount
    minWalletAmount: {
      type: Number,
      default: 1,
      min: 0
    },
    // For coupon_offer: optional specific coupon code (auto-picks active coupon if blank)
    couponCodeOverride: {
      type: String,
      default: '',
      trim: true,
      uppercase: true
    },
    lastRunAt: {
      type: Date,
      default: null
    },
    lastSentCount: {
      type: Number,
      default: 0
    }
  },
  { timestamps: true }
);

module.exports = mongoose.model('PromoNotificationRule', promoNotificationRuleSchema);
