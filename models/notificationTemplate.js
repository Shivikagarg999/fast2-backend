const mongoose = require('mongoose');

const notificationTemplateSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      trim: true
    },
    category: {
      type: String,
      enum: ['retention', 'order', 'payment', 'delivery', 'driver', 'account'],
      required: true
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
      default: true
    },
    title: {
      type: String,
      required: true,
      maxlength: 120
    },
    body: {
      type: String,
      required: true,
      maxlength: 500
    },
    placeholders: {
      type: [String],
      default: []
    },
    // Optional WhatsApp Cloud API template settings (used by cart_abandonment & winback)
    whatsappEnabled: {
      type: Boolean,
      default: false
    },
    whatsappTemplateName: {
      type: String,
      default: '',
      trim: true
    },
    whatsappLanguage: {
      type: String,
      default: 'en_US',
      trim: true
    },
    // Timing & cooldown settings for automated retention sweeps
    abandonAfterMinutes: {
      type: Number,
      default: 60,
      min: 1
    },
    sweepWindowMinutes: {
      type: Number,
      default: 60,
      min: 5
    },
    cooldownHours: {
      type: Number,
      default: 24,
      min: 0
    },
    inactiveAfterDays: {
      type: Number,
      default: 14,
      min: 1
    },
    cooldownDays: {
      type: Number,
      default: 14,
      min: 0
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

module.exports = mongoose.models.NotificationTemplate || mongoose.model('NotificationTemplate', notificationTemplateSchema);
