const mongoose = require('mongoose');

const orderTimelineSchema = new mongoose.Schema(
  {
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
      index: true,
    },
    status: {
      type: String,
      required: true,
    },
    previousStatus: {
      type: String,
      default: '',
    },
    changedBy: {
      role: {
        type: String,
        enum: ['admin', 'seller', 'driver', 'system', 'user'],
        default: 'system',
      },
      id: {
        type: mongoose.Schema.Types.ObjectId,
        default: null,
      },
      name: {
        type: String,
        default: '',
      },
    },
    note: {
      type: String,
      default: '',
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

orderTimelineSchema.index({ order: 1, createdAt: 1 });

module.exports = mongoose.model('OrderTimeline', orderTimelineSchema);
