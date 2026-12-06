require('dotenv').config();

const mongoose = require('mongoose');
const Product = require('../models/product');
const Seller = require('../models/seller');
const Category = require('../models/category');

// ─── Test product config — tweak here if needed ───────────────────────────
const CONFIG = {
  name: 'TEST PRODUCT - ₹1 (WhatsApp flow)',
  price: 1,
  serviceablePincodes: ['474011', '246725'],
  // Meta's catalog needs an image_link, so give it a placeholder.
  imageUrl: 'https://via.placeholder.com/300x300.png?text=TEST+1Rs',
};

const createTestProduct = async () => {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required (run this on the server where .env lives)');

  await mongoose.connect(process.env.MONGO_URI);
  console.log('Connected to MongoDB');

  // A real Order (built from a WhatsApp order) requires a seller, so the test
  // product must point at a valid one. Prefer a seller that already has a shop.
  const seller =
    (await Seller.findOne({ shop: { $ne: null } }).select('_id shop')) ||
    (await Seller.findOne({}).select('_id shop'));
  if (!seller) throw new Error('No seller found — create a seller first, then re-run.');

  const category = await Category.findOne({}).select('_id name');
  if (!category) throw new Error('No category found — create a category first, then re-run.');

  // Reuse the test product if it already exists (idempotent re-runs).
  let product = await Product.findOne({ name: CONFIG.name });
  const fields = {
    name: CONFIG.name,
    description: 'Automated test product. Price ₹1. Safe to delete.',
    category: category._id,
    price: CONFIG.price,
    oldPrice: CONFIG.price,
    gstPercent: 0,
    taxType: 'inclusive',
    unit: 'piece',
    unitValue: 1,
    seller: seller._id,
    ...(seller.shop && { shop: seller.shop }),
    quantity: 9999,
    minOrderQuantity: 1,
    maxOrderQuantity: 10,
    stockStatus: 'in-stock',
    images: [{ url: CONFIG.imageUrl, altText: 'Test product', isPrimary: true, order: 0 }],
    serviceablePincodes: CONFIG.serviceablePincodes,
    isActive: true,
  };

  if (product) {
    Object.assign(product, fields);
    await product.save();
    console.log('Updated existing test product.');
  } else {
    product = new Product(fields);
    await product.save();
    console.log('Created new test product.');
  }

  console.log('------------------------------------------------------------');
  console.log('Product _id :', product._id.toString());
  console.log('Slug        :', product.slug);
  console.log('Price       : ₹', product.price);
  console.log('Pincodes    :', product.serviceablePincodes.join(', '));
  console.log('Seller      :', seller._id.toString());
  console.log('Category    :', category.name, category._id.toString());
  console.log('Stock       :', product.stockStatus, '| active:', product.isActive);
  console.log('------------------------------------------------------------');
  console.log('Meta catalog retailer_id = the Product _id above.');
  console.log('If testing via the WhatsApp catalog, let Meta re-sync the feed first.');
};

createTestProduct()
  .catch((error) => {
    console.error('Create test product failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
