const mongoose = require('mongoose');

// Atomic per-shop sequences (bill numbers, purchase numbers).
const shopCounterSchema = new mongoose.Schema({
  shop: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true },
  key: { type: String, required: true },
  seq: { type: Number, default: 0 },
});

shopCounterSchema.index({ shop: 1, key: 1 }, { unique: true });

shopCounterSchema.statics.next = async function next(shopId, key) {
  const doc = await this.findOneAndUpdate(
    { shop: shopId, key },
    { $inc: { seq: 1 } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  return doc.seq;
};

module.exports = mongoose.models.ShopCounter || mongoose.model('ShopCounter', shopCounterSchema);
