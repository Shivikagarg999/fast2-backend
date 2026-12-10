const mongoose = require('mongoose');

// What a shop prints on its own invoices (independent of GMKart branding).
const shopBillingProfileSchema = new mongoose.Schema(
  {
    shop: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true, unique: true },
    businessName: { type: String, default: '' },
    address: { type: String, default: '' },
    phone: { type: String, default: '' },
    email: { type: String, default: '' },
    gstin: { type: String, default: '' },
    stateName: { type: String, default: '' },
    logoUrl: { type: String, default: '' },
    invoicePrefix: { type: String, default: 'INV' },
    pricesIncludeTax: { type: Boolean, default: true },
    footerNote: { type: String, default: 'Thank you for shopping with us!' },
    terms: { type: String, default: '' },
  },
  { timestamps: true }
);

module.exports =
  mongoose.models.ShopBillingProfile || mongoose.model('ShopBillingProfile', shopBillingProfileSchema);
