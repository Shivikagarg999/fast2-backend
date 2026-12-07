require('dotenv').config();

const mongoose = require('mongoose');
const Product = require('../models/product');
const Seller = require('../models/seller');
const Category = require('../models/category');
const Shop = require('../models/shop');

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

  // The user app lists products from shops that are OPEN, geo-located, and near
  // the shopper's GPS — NOT by serviceablePincodes. So to see this product in
  // the app, it must hang off a suitable shop. Pick in priority order:
  //   1) SHOP_ID env override
  //   2) an open, geo-located shop in one of the target pincodes
  //   3) any open, geo-located shop
  //   4) any shop at all (WhatsApp testing still works via serviceablePincodes)
  const hasGeo = { 'address.location.coordinates.0': { $exists: true } };
  let shop = null;
  if (process.env.SHOP_ID) {
    shop = await Shop.findById(process.env.SHOP_ID);
    if (!shop) throw new Error(`SHOP_ID ${process.env.SHOP_ID} not found`);
  }
  shop = shop
    || await Shop.findOne({ isActive: true, isOpen: true, 'address.pincode': { $in: CONFIG.serviceablePincodes }, ...hasGeo })
    || await Shop.findOne({ isActive: true, isOpen: true, ...hasGeo })
    || await Shop.findOne({ isActive: true, 'address.pincode': { $in: CONFIG.serviceablePincodes } })
    || await Shop.findOne({});

  const seller = shop?.seller
    ? await Seller.findById(shop.seller).select('_id')
    : (await Seller.findOne({ shop: { $ne: null } }).select('_id shop')) || (await Seller.findOne({}).select('_id shop'));
  if (!seller) throw new Error('No seller found — create a seller first, then re-run.');

  const category = await Category.findOne({}).select('_id name');
  if (!category) throw new Error('No category found — create a category first, then re-run.');

  // Reuse the test product if it already exists (idempotent re-runs).
  let product = await Product.findOne({ name: CONFIG.name });
  const fields = {
    name: CONFIG.name,
    description: 'Automated test product. Price ₹1. Safe to delete.',
    tags: ['test'],
    category: category._id,
    price: CONFIG.price,
    oldPrice: CONFIG.price,
    gstPercent: 0,
    taxType: 'inclusive',
    unit: 'piece',
    unitValue: 1,
    seller: seller._id,
    ...(shop?._id && { shop: shop._id }),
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

  // App visibility depends entirely on the shop, so spell out its state.
  if (shop) {
    const coords = shop.address?.location?.coordinates;
    console.log('Shop        :', shop.shopName || shop._id.toString());
    console.log('Shop pincode:', shop.address?.pincode || '(none)');
    console.log('Shop isOpen :', shop.isOpen, '| isActive:', shop.isActive);
    console.log('Shop geo    :', coords && coords.length === 2 ? `[lng ${coords[0]}, lat ${coords[1]}]` : '(NO geo location)');
    console.log('------------------------------------------------------------');
    console.log('APP VISIBILITY: the app shows products from OPEN, geo-located shops');
    console.log('within ~5km of the shopper\'s GPS. To see this product in the app:');
    if (!shop.isOpen) console.log('  ⚠ This shop is CLOSED — open it, or it will not appear in the app.');
    if (!coords || coords.length !== 2) console.log('  ⚠ This shop has NO geo location — it cannot appear in the geo feed.');
    if (coords && coords.length === 2) console.log(`  → Set your app/test GPS near lat ${coords[1]}, lng ${coords[0]}.`);
  } else {
    console.log('⚠ No shop attached — product will NOT appear in the app geo feed.');
  }
  console.log('------------------------------------------------------------');
  console.log('serviceablePincodes only drive the WhatsApp flow + the ?pincode= API,');
  console.log('NOT the app home feed. Meta catalog retailer_id = the Product _id above.');
};

createTestProduct()
  .catch((error) => {
    console.error('Create test product failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
