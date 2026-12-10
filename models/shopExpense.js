const mongoose = require('mongoose');
const { actorSchema } = require('./shopBillingLineItem');

const SHOP_EXPENSE_CATEGORIES = [
  'rent',
  'salary',
  'utilities',
  'transport',
  'packaging',
  'maintenance',
  'marketing',
  'bank_charges',
  'misc',
];

const shopExpenseSchema = new mongoose.Schema(
  {
    shop: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true, index: true },
    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', default: null },
    date: { type: Date, default: Date.now, index: true },
    category: { type: String, enum: SHOP_EXPENSE_CATEGORIES, default: 'misc' },
    description: { type: String, required: true, trim: true },
    amount: { type: Number, required: true, min: 0 },
    paymentMode: { type: String, enum: ['cash', 'upi', 'card', 'bank_transfer', 'other'], default: 'cash' },
    reference: { type: String, default: '' },
    createdBy: { type: actorSchema, default: () => ({}) },
  },
  { timestamps: true }
);

shopExpenseSchema.index({ shop: 1, date: -1 });

const ShopExpense = mongoose.models.ShopExpense || mongoose.model('ShopExpense', shopExpenseSchema);
module.exports = ShopExpense;
module.exports.SHOP_EXPENSE_CATEGORIES = SHOP_EXPENSE_CATEGORIES;
