const mongoose = require('mongoose');

const stockLogSchema = new mongoose.Schema(
  {
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Product',
      required: true,
      index: true,
    },
    shop: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Shop',
      default: null,
      index: true,
    },
    seller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Seller',
      default: null,
      index: true,
    },
    previousQuantity: {
      type: Number,
      required: true,
    },
    newQuantity: {
      type: Number,
      required: true,
    },
    delta: {
      type: Number,
      required: true,
    },
    changeType: {
      type: String,
      enum: [
        'manual',
        'order_placed',
        'order_cancelled',
        'return',
        'bulk_upload',
        'restock',
        'pos_sale',
        'pos_cancelled',
        'purchase',
        'purchase_deleted',
        'grn_received',
        'grn_cancelled',
        'purchase_return',
        'purchase_return_cancelled',
      ],
      required: true,
      index: true,
    },
    changeReason: {
      type: String,
      default: '',
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      default: null,
    },
    changedBy: {
      role: {
        type: String,
        enum: ['admin', 'seller', 'system', 'user'],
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
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

stockLogSchema.index({ createdAt: -1 });

module.exports = mongoose.model('StockLog', stockLogSchema);
