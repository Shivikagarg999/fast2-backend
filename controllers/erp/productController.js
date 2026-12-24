const mongoose = require('mongoose');
const Product = require('../../models/product');
const Category = require('../../models/category');
const Subcategory = require('../../models/subcategory');
const Order = require('../../models/order');
const StockLog = require('../../models/stockLog');
const ReturnRequest = require('../../models/returnRequest');
const Seller = require('../../models/seller');
const Shop = require('../../models/shop');
const ShopReview = require('../../models/shopReview');
const imagekit = require('../../utils/imagekit');
const {
  generateUniqueBarcode,
  normalizeBarcode,
  isValidBarcode,
  findBarcodeConflict,
} = require('../../utils/barcode');

function buildSellerProductScope(erpUser) {
  if (erpUser.role !== 'seller') return {};
  const orConditions = [{ seller: erpUser.sellerId }];
  if (erpUser.shopId) {
    orConditions.push({ shop: erpUser.shopId });
  }
  return { $or: orConditions };
}

function extractPrimarySku(product) {
  if (Array.isArray(product.variants)) {
    for (const v of product.variants) {
      if (Array.isArray(v.options)) {
        for (const opt of v.options) {
          if (opt.sku && String(opt.sku).trim()) {
            return String(opt.sku).trim();
          }
        }
      }
    }
  }
  return `GMK-${String(product._id).slice(-6).toUpperCase()}`;
}

function formatProductRow(product) {
  return {
    _id: product._id,
    name: product.name,
    sku: extractPrimarySku(product),
    barcode: product.barcode || '',
    brand: product.brand || '',
    image: product.images?.[0]?.url || '',
    imagesCount: Array.isArray(product.images) ? product.images.length : 0,
    category: product.category || null,
    subcategory: product.subcategory || null,
    shop: product.shop || null,
    seller: product.seller || null,
    price: Number(product.price || 0),
    oldPrice: Number(product.oldPrice || 0),
    purchasePrice: Number(product.purchasePrice || 0),
    avgCost: Number(product.avgCost || 0),
    itemCode: product.itemCode || '',
    discountPercentage: Number(product.discountPercentage || 0),
    quantity: Number(product.quantity || 0),
    lowStockThreshold: Number(product.lowStockThreshold ?? 10),
    stockStatus: product.stockStatus,
    isActive: product.isActive !== false,
    tags: product.tags || [],
    hsnCode: product.hsnCode || '',
    gstPercent: Number(product.gstPercent || 0),
    taxType: product.taxType || 'inclusive',
    unit: product.unit || '',
    unitValue: product.unitValue ?? null,
    createdAt: product.createdAt,
    updatedAt: product.updatedAt,
  };
}

function parseMaybeJSON(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed;
  } catch {
    return fallback;
  }
}

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

async function checkBarcode(barcode, owner, excludeId) {
  if (!isValidBarcode(barcode)) {
    return 'Barcode must be 3-48 characters: letters, numbers, - . _';
  }
  const clash = await findBarcodeConflict(Product, barcode, owner, excludeId);
  return clash ? `Barcode ${barcode} is already used by "${clash.name}"` : null;
}

async function uploadImagesToImageKit(files, ownerId) {
  const uploaded = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    try {
      const res = await imagekit.upload({
        file: file.buffer.toString('base64'),
        fileName: `erp_product_${ownerId}_${Date.now()}_${i}.jpg`,
        folder: '/erp-products/images',
        useUniqueFileName: true,
      });
      uploaded.push({
        url: res.url,
        altText: `Product image ${i + 1}`,
        isPrimary: false,
        order: i,
      });
    } catch (err) {
      console.error(`ERP image upload error (${i}):`, err.message);
    }
  }
  return uploaded;
}

// ─────────────────────────────────────────────────────────────────────────
// List / Dashboard / Detail
// ─────────────────────────────────────────────────────────────────────────

exports.getProducts = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      shopId,
      categoryId,
      subcategoryId,
      status,
      stockStatus,
      minPrice,
      maxPrice,
      brand,
      tag,
      search,
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = req.query;

    const filter = { ...buildSellerProductScope(req.erpUser) };

    if (req.erpUser.role === 'admin' && shopId && mongoose.Types.ObjectId.isValid(shopId)) {
      filter.shop = shopId;
    }
    if (categoryId && mongoose.Types.ObjectId.isValid(categoryId)) {
      filter.category = categoryId;
    }
    if (subcategoryId && mongoose.Types.ObjectId.isValid(subcategoryId)) {
      filter.subcategory = subcategoryId;
    }
    if (status === 'active') filter.isActive = { $ne: false };
    if (status === 'inactive') filter.isActive = false;

    if (stockStatus === 'out-of-stock') {
      filter.$and = filter.$and || [];
      filter.$and.push({ $or: [{ stockStatus: 'out-of-stock' }, { quantity: { $lte: 0 } }] });
    } else if (stockStatus === 'in-stock') {
      filter.stockStatus = 'in-stock';
      filter.quantity = { $gt: 0 };
    } else if (stockStatus === 'low-stock') {
      filter.$and = filter.$and || [];
      filter.$and.push({
        quantity: { $gt: 0 },
        $expr: { $lte: ['$quantity', { $ifNull: ['$lowStockThreshold', 10] }] },
      });
    }

    if (minPrice || maxPrice) {
      filter.price = {};
      if (minPrice) filter.price.$gte = Number(minPrice);
      if (maxPrice) filter.price.$lte = Number(maxPrice);
    }

    if (brand && String(brand).trim()) {
      filter.brand = new RegExp(String(brand).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }
    if (tag && String(tag).trim()) {
      filter.tags = String(tag).trim();
    }

    if (search && String(search).trim()) {
      const term = String(search).trim();
      const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const searchOr = [{ name: regex }, { brand: regex }, { barcode: regex }, { 'variants.options.sku': regex }];
      if (mongoose.Types.ObjectId.isValid(term)) searchOr.push({ _id: term });
      filter.$and = filter.$and || [];
      filter.$and.push({ $or: searchOr });
    }

    const allowedSort = {
      name: 'name',
      price: 'price',
      quantity: 'quantity',
      createdAt: 'createdAt',
      discountPercentage: 'discountPercentage',
    };
    const sortField = allowedSort[sortBy] || 'createdAt';
    const sortDir = sortOrder === 'asc' ? 1 : -1;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [products, total] = await Promise.all([
      Product.find(filter)
        .populate('shop', 'shopName')
        .populate('category', 'name')
        .populate('subcategory', 'name')
        .sort({ [sortField]: sortDir })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Product.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      items: products.map(formatProductRow),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (err) {
    console.error('ERP getProducts error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load products', error: err.message });
  }
};

exports.getProductsDashboard = async (req, res) => {
  try {
    const scope = buildSellerProductScope(req.erpUser);
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [total, active, inactive, noImages, zeroQty, recentCount, categoryBreakdown] = await Promise.all([
      Product.countDocuments(scope),
      Product.countDocuments({ ...scope, isActive: { $ne: false } }),
      Product.countDocuments({ ...scope, isActive: false }),
      Product.countDocuments({ ...scope, $or: [{ images: { $exists: false } }, { images: { $size: 0 } }] }),
      Product.countDocuments({ ...scope, quantity: { $lte: 0 } }),
      Product.countDocuments({ ...scope, createdAt: { $gte: sevenDaysAgo } }),
      Product.aggregate([
        { $match: scope },
        { $group: { _id: '$category', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 10 },
      ]),
    ]);

    const categoryIds = categoryBreakdown.map((c) => c._id).filter(Boolean);
    const categories = await Category.find({ _id: { $in: categoryIds } }).select('name').lean();
    const categoryNameMap = new Map(categories.map((c) => [String(c._id), c.name]));
    const byCategory = categoryBreakdown.map((c) => ({
      categoryId: c._id,
      name: c._id ? categoryNameMap.get(String(c._id)) || 'Unknown' : 'Uncategorized',
      count: c.count,
    }));

    const recentProducts = await Product.find({ ...scope, createdAt: { $gte: sevenDaysAgo } })
      .populate('shop', 'shopName')
      .populate('category', 'name')
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();

    return res.json({
      success: true,
      stats: {
        total,
        active,
        inactive,
        noImages,
        zeroQty,
        recentCount,
      },
      byCategory,
      recentProducts: recentProducts.map(formatProductRow),
    });
  } catch (err) {
    console.error('ERP getProductsDashboard error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load product dashboard', error: err.message });
  }
};

exports.getProductDetail = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID' });
    }

    const filter = { _id: productId, ...buildSellerProductScope(req.erpUser) };
    const product = await Product.findOne(filter)
      .populate('shop', 'shopName')
      .populate('category', 'name gstPercent hsnCode')
      .populate('subcategory', 'name')
      .populate('seller', 'name businessName email')
      .lean();

    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    return res.json({ success: true, product });
  } catch (err) {
    console.error('ERP getProductDetail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load product', error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Create / Update / Delete
// ─────────────────────────────────────────────────────────────────────────

exports.createProduct = async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.name || !String(body.name).trim()) {
      return res.status(400).json({ success: false, message: 'Product name is required' });
    }
    if (!body.price || Number(body.price) <= 0) {
      return res.status(400).json({ success: false, message: 'A valid price is required' });
    }

    // Resolve seller/shop ownership
    let sellerId = null;
    let shopId = null;
    if (req.erpUser.role === 'seller') {
      sellerId = req.erpUser.sellerId;
      shopId = req.erpUser.shopId;
    } else {
      if (!body.sellerId || !mongoose.Types.ObjectId.isValid(body.sellerId)) {
        return res.status(400).json({ success: false, message: 'sellerId is required when creating a product as admin' });
      }
      const seller = await Seller.findById(body.sellerId);
      if (!seller) {
        return res.status(404).json({ success: false, message: 'Seller not found' });
      }
      sellerId = seller._id;
      const shop = body.shopId && mongoose.Types.ObjectId.isValid(body.shopId)
        ? await Shop.findById(body.shopId)
        : await Shop.findOne({ seller: seller._id });
      shopId = shop?._id || null;
    }

    // Resolve category
    let categoryId = body.category;
    if (categoryId && !mongoose.Types.ObjectId.isValid(categoryId)) {
      const category = await Category.findOne({ name: categoryId });
      if (!category) {
        return res.status(404).json({ success: false, message: `Category '${categoryId}' not found` });
      }
      categoryId = category._id;
    }
    if (!categoryId) {
      return res.status(400).json({ success: false, message: 'Category is required' });
    }
    const foundCategory = await Category.findById(categoryId);
    if (!foundCategory) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    let subcategoryId = undefined;
    if (body.subcategory) {
      if (!mongoose.Types.ObjectId.isValid(body.subcategory)) {
        return res.status(400).json({ success: false, message: 'Invalid subcategory' });
      }
      const subcategory = await Subcategory.findById(body.subcategory);
      if (!subcategory) {
        return res.status(404).json({ success: false, message: 'Subcategory not found' });
      }
      subcategoryId = subcategory._id;
    }

    const barcode = normalizeBarcode(body.barcode);
    if (barcode) {
      const barcodeError = await checkBarcode(barcode, { shop: shopId, seller: sellerId });
      if (barcodeError) return res.status(400).json({ success: false, message: barcodeError });
    }

    const quantity = Number(body.quantity) || 0;
    const stockStatus = quantity > 0 ? 'in-stock' : 'out-of-stock';
    const price = Number(body.price);
    const oldPrice = Number(body.oldPrice) || 0;
    const discountPercentage = oldPrice > price
      ? Math.round(((oldPrice - price) / oldPrice) * 100)
      : Number(body.discountPercentage) || 0;

    const variants = parseMaybeJSON(body.variants, []);
    const serviceablePincodes = parseMaybeJSON(body.serviceablePincodes, []);
    const tags = parseMaybeJSON(body.tags, Array.isArray(body.tags) ? body.tags : []);

    let images = [];
    const imageFiles = req.files?.images || [];
    if (imageFiles.length > 0) {
      images = await uploadImagesToImageKit(imageFiles, sellerId || 'admin');
      if (images.length > 0) images[0].isPrimary = true;
    }

    const product = new Product({
      name: String(body.name).trim(),
      description: body.description || '',
      brand: body.brand || '',
      barcode: barcode || undefined,
      category: categoryId,
      subcategory: subcategoryId,
      tags: Array.isArray(tags) ? tags : [],
      price,
      oldPrice,
      discountPercentage,
      hsnCode: body.hsnCode || foundCategory.hsnCode || '',
      gstPercent: body.gstPercent !== undefined ? Number(body.gstPercent) : (foundCategory.gstPercent || 0),
      taxType: body.taxType || foundCategory.taxType || 'inclusive',
      unit: body.unit || '',
      unitValue: body.unitValue !== undefined ? Number(body.unitValue) : undefined,
      seller: sellerId,
      shop: shopId,
      quantity,
      minOrderQuantity: Number(body.minOrderQuantity) || 1,
      maxOrderQuantity: Number(body.maxOrderQuantity) || 10,
      stockStatus,
      lowStockThreshold: Number(body.lowStockThreshold) || 10,
      images,
      delivery: {
        estimatedDeliveryTime: body.estimatedDeliveryTime || '',
        deliveryCharges: Number(body.deliveryCharges) || 0,
        freeDeliveryThreshold: Number(body.freeDeliveryThreshold) || 0,
      },
      serviceablePincodes: Array.isArray(serviceablePincodes) ? serviceablePincodes : [],
      variants: Array.isArray(variants) ? variants : [],
      isActive: true,
    });

    await product.save();

    if (sellerId) {
      await Seller.updateOne({ _id: sellerId }, { $addToSet: { products: product._id } });
    }
    if (shopId) {
      await Shop.updateOne(
        { _id: shopId },
        { $addToSet: { products: product._id, categories: categoryId } }
      );
      await Shop.updateOne({ _id: shopId }, [
        { $set: { 'analytics.totalProductsListed': { $size: '$products' } } },
      ]).catch(() => {});
    }

    await StockLog.create({
      product: product._id,
      shop: shopId,
      seller: sellerId,
      previousQuantity: 0,
      newQuantity: quantity,
      delta: quantity,
      changeType: 'manual',
      changeReason: 'Product created via ERP',
      changedBy: { role: req.erpUser.role, id: req.erpUser.id, name: req.erpUser.name },
    });

    return res.status(201).json({ success: true, message: 'Product created successfully', product });
  } catch (err) {
    console.error('ERP createProduct error:', err);
    if (err.name === 'ValidationError') {
      return res.status(400).json({ success: false, message: Object.values(err.errors).map((e) => e.message).join(', ') });
    }
    return res.status(500).json({ success: false, message: 'Failed to create product', error: err.message });
  }
};

exports.updateProduct = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID' });
    }

    const filter = { _id: productId, ...buildSellerProductScope(req.erpUser) };
    const existing = await Product.findOne(filter);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Product not found or access denied' });
    }

    const body = req.body || {};

    let categoryId = existing.category;
    if (body.category) {
      categoryId = mongoose.Types.ObjectId.isValid(body.category)
        ? body.category
        : (await Category.findOne({ name: body.category }))?._id || existing.category;
    }
    const foundCategory = await Category.findById(categoryId);

    let subcategoryId = existing.subcategory;
    if (body.subcategory) {
      if (!mongoose.Types.ObjectId.isValid(body.subcategory)) {
        return res.status(400).json({ success: false, message: 'Invalid subcategory' });
      }
      const subcategory = await Subcategory.findById(body.subcategory);
      if (!subcategory) {
        return res.status(404).json({ success: false, message: 'Subcategory not found' });
      }
      subcategoryId = subcategory._id;
    } else if (body.subcategory === '') {
      subcategoryId = undefined;
    }

    const price = body.price !== undefined ? Number(body.price) : existing.price;
    const oldPrice = body.oldPrice !== undefined ? Number(body.oldPrice) : existing.oldPrice;
    const discountPercentage = oldPrice > price
      ? Math.round(((oldPrice - price) / oldPrice) * 100)
      : (body.discountPercentage !== undefined ? Number(body.discountPercentage) : existing.discountPercentage);

    let quantity = existing.quantity;
    let stockStatus = existing.stockStatus;
    const prevQuantity = Number(existing.quantity || 0);
    if (body.quantity !== undefined) {
      quantity = Math.max(0, Number(body.quantity) || 0);
      stockStatus = quantity > 0 ? 'in-stock' : 'out-of-stock';
    }
    if (body.stockStatus && ['in-stock', 'out-of-stock'].includes(body.stockStatus)) {
      stockStatus = body.stockStatus;
    }

    let images = existing.images || [];
    if (body.imagesToRemove) {
      const toRemove = parseMaybeJSON(body.imagesToRemove, []);
      const removeSet = new Set((Array.isArray(toRemove) ? toRemove : [toRemove]).map(String));
      images = images.filter((img) => !removeSet.has(String(img._id)));
    }
    const imageFiles = req.files?.images || [];
    if (imageFiles.length > 0) {
      const room = Math.max(0, 5 - images.length);
      const uploaded = await uploadImagesToImageKit(imageFiles.slice(0, room), existing.seller || 'admin');
      images = [...images, ...uploaded.map((img, idx) => ({ ...img, order: images.length + idx }))];
    }
    if (body.primaryImageId) {
      images = images.map((img) => ({ ...img, isPrimary: String(img._id) === String(body.primaryImageId) }));
    } else if (images.length > 0 && !images.some((img) => img.isPrimary)) {
      images[0].isPrimary = true;
    }

    const variants = body.variants !== undefined ? parseMaybeJSON(body.variants, existing.variants) : existing.variants;
    const serviceablePincodes = body.serviceablePincodes !== undefined
      ? parseMaybeJSON(body.serviceablePincodes, existing.serviceablePincodes)
      : existing.serviceablePincodes;
    const tags = body.tags !== undefined ? parseMaybeJSON(body.tags, existing.tags) : existing.tags;

    // A blank value keeps the current barcode; every product must have one.
    let barcode = normalizeBarcode(body.barcode);
    if (barcode && barcode !== existing.barcode) {
      const barcodeError = await checkBarcode(barcode, existing, existing._id);
      if (barcodeError) return res.status(400).json({ success: false, message: barcodeError });
    }
    barcode = barcode || existing.barcode || (await generateUniqueBarcode(Product));

    const updateData = {
      barcode,
      name: body.name !== undefined ? String(body.name).trim() : existing.name,
      description: body.description !== undefined ? body.description : existing.description,
      brand: body.brand !== undefined ? body.brand : existing.brand,
      category: categoryId,
      subcategory: subcategoryId,
      tags: Array.isArray(tags) ? tags : existing.tags,
      price,
      oldPrice,
      discountPercentage,
      hsnCode: body.hsnCode !== undefined ? body.hsnCode : (foundCategory?.hsnCode ?? existing.hsnCode),
      gstPercent: body.gstPercent !== undefined ? Number(body.gstPercent) : existing.gstPercent,
      taxType: body.taxType !== undefined ? body.taxType : existing.taxType,
      unit: body.unit !== undefined ? body.unit : existing.unit,
      unitValue: body.unitValue !== undefined ? Number(body.unitValue) : existing.unitValue,
      quantity,
      minOrderQuantity: body.minOrderQuantity !== undefined ? Number(body.minOrderQuantity) : existing.minOrderQuantity,
      maxOrderQuantity: body.maxOrderQuantity !== undefined ? Number(body.maxOrderQuantity) : existing.maxOrderQuantity,
      stockStatus,
      lowStockThreshold: body.lowStockThreshold !== undefined ? Number(body.lowStockThreshold) : existing.lowStockThreshold,
      images,
      delivery: {
        estimatedDeliveryTime: body.estimatedDeliveryTime !== undefined ? body.estimatedDeliveryTime : existing.delivery?.estimatedDeliveryTime,
        deliveryCharges: body.deliveryCharges !== undefined ? Number(body.deliveryCharges) : existing.delivery?.deliveryCharges,
        freeDeliveryThreshold: body.freeDeliveryThreshold !== undefined ? Number(body.freeDeliveryThreshold) : existing.delivery?.freeDeliveryThreshold,
      },
      serviceablePincodes: Array.isArray(serviceablePincodes) ? serviceablePincodes : existing.serviceablePincodes,
      variants: Array.isArray(variants) ? variants : existing.variants,
      isActive: body.isActive !== undefined ? (body.isActive === 'true' || body.isActive === true) : existing.isActive,
    };

    const updated = await Product.findByIdAndUpdate(productId, updateData, { new: true, runValidators: true })
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('shop', 'shopName');

    if (quantity !== prevQuantity) {
      await StockLog.create({
        product: updated._id,
        shop: updated.shop?._id || updated.shop || null,
        seller: updated.seller || null,
        previousQuantity: prevQuantity,
        newQuantity: quantity,
        delta: quantity - prevQuantity,
        changeType: 'manual',
        changeReason: 'Product edited via ERP',
        changedBy: { role: req.erpUser.role, id: req.erpUser.id, name: req.erpUser.name },
      });
    }

    return res.json({ success: true, message: 'Product updated successfully', product: updated });
  } catch (err) {
    console.error('ERP updateProduct error:', err);
    if (err.name === 'ValidationError') {
      return res.status(400).json({ success: false, message: Object.values(err.errors).map((e) => e.message).join(', ') });
    }
    return res.status(500).json({ success: false, message: 'Failed to update product', error: err.message });
  }
};

exports.deleteProduct = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID' });
    }

    const filter = { _id: productId, ...buildSellerProductScope(req.erpUser) };
    const product = await Product.findOneAndUpdate(filter, { $set: { isActive: false } }, { new: true });
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found or access denied' });
    }

    return res.json({ success: true, message: 'Product deactivated (soft deleted)', product: formatProductRow(product) });
  } catch (err) {
    console.error('ERP deleteProduct error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete product', error: err.message });
  }
};

exports.toggleProductStatus = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID' });
    }

    const filter = { _id: productId, ...buildSellerProductScope(req.erpUser) };
    const product = await Product.findOne(filter);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found or access denied' });
    }

    product.isActive = !product.isActive;
    await product.save();

    return res.json({
      success: true,
      message: `Product ${product.isActive ? 'activated' : 'deactivated'}`,
      product: formatProductRow(product),
    });
  } catch (err) {
    console.error('ERP toggleProductStatus error:', err);
    return res.status(500).json({ success: false, message: 'Failed to toggle status', error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Bulk actions
// ─────────────────────────────────────────────────────────────────────────

exports.bulkAction = async (req, res) => {
  try {
    const { ids, action, categoryId } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, message: 'No product IDs provided' });
    }
    const validIds = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
    const filter = { _id: { $in: validIds }, ...buildSellerProductScope(req.erpUser) };

    let result;
    if (action === 'activate') {
      result = await Product.updateMany(filter, { $set: { isActive: true } });
    } else if (action === 'deactivate') {
      result = await Product.updateMany(filter, { $set: { isActive: false } });
    } else if (action === 'delete') {
      result = await Product.updateMany(filter, { $set: { isActive: false } });
    } else if (action === 'change-category') {
      if (!categoryId || !mongoose.Types.ObjectId.isValid(categoryId)) {
        return res.status(400).json({ success: false, message: 'A valid categoryId is required' });
      }
      const category = await Category.findById(categoryId);
      if (!category) {
        return res.status(404).json({ success: false, message: 'Category not found' });
      }
      result = await Product.updateMany(filter, {
        $set: { category: categoryId, hsnCode: category.hsnCode, gstPercent: category.gstPercent },
      });
    } else {
      return res.status(400).json({ success: false, message: 'Invalid bulk action' });
    }

    return res.json({
      success: true,
      message: `${result.modifiedCount} product(s) updated`,
      modifiedCount: result.modifiedCount,
    });
  } catch (err) {
    console.error('ERP bulkAction error:', err);
    return res.status(500).json({ success: false, message: 'Bulk action failed', error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Bulk CSV upload
// ─────────────────────────────────────────────────────────────────────────

const CSV_COLUMNS = [
  'name', 'description', 'brand', 'category', 'subcategory', 'price', 'oldPrice',
  'discountPercentage', 'quantity', 'unit', 'unitValue', 'hsnCode', 'gstPercent',
  'tags', 'minOrderQuantity', 'maxOrderQuantity', 'barcode',
];

function parseCsvLine(line) {
  const cells = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells.map((c) => c.trim());
}

exports.getBulkTemplate = async (req, res) => {
  const headerRow = [...CSV_COLUMNS, req.erpUser.role === 'admin' ? 'sellerEmail' : null].filter(Boolean);
  const sampleRow = [
    'Fresh Tomatoes 500g', 'Farm fresh red tomatoes', 'GMKart Fresh', 'Vegetables', 'Fresh Vegetables',
    '45', '55', '', '100', 'g', '500', '0702', '5', 'fresh;vegetables', '1', '10', '110001;110002', '',
  ];
  if (req.erpUser.role === 'admin') sampleRow.push('seller@example.com');

  const csv = [headerRow.join(','), sampleRow.join(',')].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="gmkart-product-bulk-template.csv"');
  return res.send(csv);
};

exports.bulkUploadProducts = async (req, res) => {
  try {
    let { csv } = req.body || {};
    if (req.file?.buffer) {
      csv = req.file.buffer.toString('utf8');
    }
    if (!csv || !String(csv).trim()) {
      return res.status(400).json({ success: false, message: 'No CSV content provided' });
    }

    const lines = String(csv).split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) {
      return res.status(400).json({ success: false, message: 'CSV must contain a header row and at least one data row' });
    }

    const headers = parseCsvLine(lines[0]).map((h) => h.trim());
    const idx = (col) => headers.findIndex((h) => h.toLowerCase() === col.toLowerCase());

    const nameIdx = idx('name');
    const categoryIdx = idx('category');
    const priceIdx = idx('price');
    if (nameIdx === -1 || categoryIdx === -1 || priceIdx === -1) {
      return res.status(400).json({
        success: false,
        message: 'CSV must include at minimum: name, category, price columns',
      });
    }

    const sellerEmailIdx = idx('sellerEmail');
    const categoryCache = new Map();
    const subcategoryCache = new Map();
    const sellerCache = new Map();

    let sellerId = null;
    let shopId = null;
    if (req.erpUser.role === 'seller') {
      sellerId = req.erpUser.sellerId;
      shopId = req.erpUser.shopId;
    }

    const results = { imported: 0, failed: 0, errors: [] };
    const createdIds = [];

    for (let i = 1; i < lines.length; i++) {
      const rowNum = i + 1;
      const cols = parseCsvLine(lines[i]);
      if (cols.every((c) => !c)) continue;

      const get = (col) => {
        const colIdx = idx(col);
        return colIdx >= 0 ? cols[colIdx] : '';
      };

      try {
        const name = get('name');
        const price = Number(get('price'));
        if (!name) {
          results.errors.push({ row: rowNum, reason: 'Missing product name' });
          results.failed++;
          continue;
        }
        if (!price || price <= 0) {
          results.errors.push({ row: rowNum, reason: 'Price must be greater than 0' });
          results.failed++;
          continue;
        }

        const categoryName = get('category');
        if (!categoryName) {
          results.errors.push({ row: rowNum, reason: 'Missing category' });
          results.failed++;
          continue;
        }
        let category = categoryCache.get(categoryName.toLowerCase());
        if (!category) {
          category = await Category.findOne({ name: new RegExp(`^${categoryName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
          if (category) categoryCache.set(categoryName.toLowerCase(), category);
        }
        if (!category) {
          results.errors.push({ row: rowNum, reason: `Category '${categoryName}' not found` });
          results.failed++;
          continue;
        }

        let subcategoryId = undefined;
        const subcategoryName = get('subcategory');
        if (subcategoryName) {
          const cacheKey = `${category._id}:${subcategoryName.toLowerCase()}`;
          let subcategory = subcategoryCache.get(cacheKey);
          if (!subcategory) {
            subcategory = await Subcategory.findOne({
              category: category._id,
              name: new RegExp(`^${subcategoryName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
            });
            if (subcategory) subcategoryCache.set(cacheKey, subcategory);
          }
          if (!subcategory) {
            results.errors.push({ row: rowNum, reason: `Subcategory '${subcategoryName}' not found under '${categoryName}'` });
            results.failed++;
            continue;
          }
          subcategoryId = subcategory._id;
        }

        let rowSellerId = sellerId;
        let rowShopId = shopId;
        if (req.erpUser.role === 'admin') {
          const sellerEmail = sellerEmailIdx >= 0 ? get('sellerEmail') : '';
          if (!sellerEmail) {
            results.errors.push({ row: rowNum, reason: 'sellerEmail is required for admin bulk upload' });
            results.failed++;
            continue;
          }
          let seller = sellerCache.get(sellerEmail.toLowerCase());
          if (!seller) {
            seller = await Seller.findOne({ email: sellerEmail.toLowerCase() });
            if (seller) sellerCache.set(sellerEmail.toLowerCase(), seller);
          }
          if (!seller) {
            results.errors.push({ row: rowNum, reason: `Seller with email '${sellerEmail}' not found` });
            results.failed++;
            continue;
          }
          rowSellerId = seller._id;
          const shop = await Shop.findOne({ seller: seller._id }).select('_id');
          rowShopId = shop?._id || null;
        }

        const oldPrice = Number(get('oldPrice')) || 0;
        const discountPercentage = oldPrice > price
          ? Math.round(((oldPrice - price) / oldPrice) * 100)
          : Number(get('discountPercentage')) || 0;
        const quantity = Number(get('quantity')) || 0;
        const tagsRaw = get('tags');

        const barcode = normalizeBarcode(get('barcode'));
        if (barcode) {
          const barcodeError = await checkBarcode(barcode, { shop: rowShopId, seller: rowSellerId });
          if (barcodeError) {
            results.errors.push({ row: rowNum, reason: barcodeError });
            results.failed++;
            continue;
          }
        }

        const product = new Product({
          name,
          description: get('description') || '',
          brand: get('brand') || '',
          barcode: barcode || undefined,
          category: category._id,
          subcategory: subcategoryId,
          tags: tagsRaw ? tagsRaw.split(';').map((t) => t.trim()).filter(Boolean) : [],
          price,
          oldPrice,
          discountPercentage,
          hsnCode: get('hsnCode') || category.hsnCode || '',
          gstPercent: get('gstPercent') !== '' ? Number(get('gstPercent')) : (category.gstPercent || 0),
          taxType: category.taxType || 'inclusive',
          unit: get('unit') || '',
          unitValue: get('unitValue') ? Number(get('unitValue')) : undefined,
          seller: rowSellerId,
          shop: rowShopId,
          quantity,
          minOrderQuantity: Number(get('minOrderQuantity')) || 1,
          maxOrderQuantity: Number(get('maxOrderQuantity')) || 10,
          stockStatus: quantity > 0 ? 'in-stock' : 'out-of-stock',
          lowStockThreshold: 10,
          serviceablePincodes: get('serviceablePincodes')
            ? get('serviceablePincodes').split(';').map((p) => p.trim()).filter(Boolean)
            : [],
          isActive: true,
        });

        await product.save();
        createdIds.push(product._id);

        if (rowSellerId) await Seller.updateOne({ _id: rowSellerId }, { $addToSet: { products: product._id } });
        if (rowShopId) await Shop.updateOne({ _id: rowShopId }, { $addToSet: { products: product._id, categories: category._id } });

        results.imported++;
      } catch (rowErr) {
        results.errors.push({ row: rowNum, reason: rowErr.message });
        results.failed++;
      }
    }

    if (createdIds.length > 0) {
      await StockLog.insertMany(
        createdIds.map((id) => ({
          product: id,
          shop: shopId,
          seller: sellerId,
          previousQuantity: 0,
          newQuantity: 0,
          delta: 0,
          changeType: 'bulk_upload',
          changeReason: 'Product created via ERP bulk CSV upload',
          changedBy: { role: req.erpUser.role, id: req.erpUser.id, name: req.erpUser.name },
        }))
      ).catch((e) => console.error('StockLog bulk insert error:', e.message));
    }

    return res.json({
      success: true,
      message: `Imported ${results.imported} product(s), ${results.failed} failed`,
      results,
    });
  } catch (err) {
    console.error('ERP bulkUploadProducts error:', err);
    return res.status(500).json({ success: false, message: 'Bulk upload failed', error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Analytics
// ─────────────────────────────────────────────────────────────────────────

exports.getProductAnalytics = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID' });
    }

    const filter = { _id: productId, ...buildSellerProductScope(req.erpUser) };
    const product = await Product.findOne(filter).lean();
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found or access denied' });
    }

    const now = new Date();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const productObjectId = new mongoose.Types.ObjectId(productId);

    const [totalAgg, last30Agg, last7Agg] = await Promise.all([
      Order.aggregate([
        { $unwind: '$items' },
        { $match: { 'items.product': productObjectId, status: { $ne: 'cancelled' } } },
        {
          $group: {
            _id: null,
            orderCount: { $sum: 1 },
            unitsSold: { $sum: '$items.quantity' },
            revenue: { $sum: { $multiply: ['$items.price', '$items.quantity'] } },
          },
        },
      ]),
      Order.aggregate([
        { $unwind: '$items' },
        {
          $match: {
            'items.product': productObjectId,
            status: { $ne: 'cancelled' },
            createdAt: { $gte: thirtyDaysAgo },
          },
        },
        { $group: { _id: null, orderCount: { $sum: 1 }, unitsSold: { $sum: '$items.quantity' }, revenue: { $sum: { $multiply: ['$items.price', '$items.quantity'] } } } },
      ]),
      Order.aggregate([
        { $unwind: '$items' },
        {
          $match: {
            'items.product': productObjectId,
            status: { $ne: 'cancelled' },
            createdAt: { $gte: sevenDaysAgo },
          },
        },
        { $group: { _id: null, orderCount: { $sum: 1 }, unitsSold: { $sum: '$items.quantity' } } },
      ]),
    ]);

    const total = totalAgg[0] || { orderCount: 0, unitsSold: 0, revenue: 0 };
    const last30 = last30Agg[0] || { orderCount: 0, unitsSold: 0, revenue: 0 };
    const last7 = last7Agg[0] || { orderCount: 0, unitsSold: 0 };

    const stockMovement = await StockLog.find({ product: productId })
      .sort({ createdAt: -1 })
      .limit(60)
      .select('previousQuantity newQuantity delta changeType createdAt')
      .lean();

    const returnedUnitsAgg = await ReturnRequest.aggregate([
      { $unwind: '$items' },
      { $match: { 'items.product': productObjectId, status: { $in: ['approved', 'picked_up', 'returned', 'refunded'] } } },
      { $group: { _id: null, returnedUnits: { $sum: '$items.quantity' } } },
    ]);
    const returnedUnits = returnedUnitsAgg[0]?.returnedUnits || 0;
    const returnRate = total.unitsSold > 0 ? Number(((returnedUnits / total.unitsSold) * 100).toFixed(2)) : 0;

    let shopRating = null;
    if (product.shop) {
      const ratingAgg = await ShopReview.aggregate([
        { $match: { shop: product.shop, isActive: { $ne: false } } },
        { $group: { _id: null, avgRating: { $avg: '$rating' }, count: { $sum: 1 } } },
      ]);
      if (ratingAgg[0]) {
        shopRating = { average: Number(ratingAgg[0].avgRating.toFixed(2)), count: ratingAgg[0].count };
      }
    }

    return res.json({
      success: true,
      analytics: {
        total: { orderCount: total.orderCount, unitsSold: total.unitsSold, revenue: Number((total.revenue || 0).toFixed(2)) },
        last30Days: { orderCount: last30.orderCount, unitsSold: last30.unitsSold, revenue: Number((last30.revenue || 0).toFixed(2)) },
        last7Days: { orderCount: last7.orderCount, unitsSold: last7.unitsSold },
        returnedUnits,
        returnRate,
        shopRating,
        stockMovement: stockMovement.reverse(),
      },
    });
  } catch (err) {
    console.error('ERP getProductAnalytics error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load product analytics', error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Barcodes
// ─────────────────────────────────────────────────────────────────────────

function barcodeScope(req, shopId) {
  const and = [buildSellerProductScope(req.erpUser)];
  if (req.erpUser.role === 'admin' && shopId && mongoose.Types.ObjectId.isValid(shopId)) {
    and.push({ shop: shopId });
  }
  return and;
}

// Exact match for a scanned code (barcode first, then variant SKU).
exports.lookupBarcode = async (req, res) => {
  try {
    const code = normalizeBarcode(req.query.code);
    if (!code) return res.status(400).json({ success: false, message: 'Barcode is required' });

    const and = barcodeScope(req, req.query.shopId);
    const product =
      (await Product.findOne({ $and: [...and, { barcode: code }] }).sort({ isActive: -1 }).lean()) ||
      (await Product.findOne({ $and: [...and, { 'variants.options.sku': code }] }).sort({ isActive: -1 }).lean());

    if (!product) {
      return res.status(404).json({ success: false, message: `No product found for barcode ${code}` });
    }
    return res.json({ success: true, product: formatProductRow(product) });
  } catch (err) {
    console.error('ERP lookupBarcode error:', err);
    return res.status(500).json({ success: false, message: 'Barcode lookup failed', error: err.message });
  }
};

// Assigns a barcode to older products that were created without one.
exports.generateMissingBarcodes = async (req, res) => {
  try {
    const and = barcodeScope(req, req.body?.shopId);
    const missing = { $or: [{ barcode: { $exists: false } }, { barcode: null }, { barcode: '' }] };
    const products = await Product.find({ $and: [...and, missing] }).select('_id').limit(500).lean();

    for (const p of products) {
      const barcode = await generateUniqueBarcode(Product);
      await Product.updateOne({ _id: p._id }, { $set: { barcode } });
    }

    const remaining = await Product.countDocuments({ $and: [...and, missing] });
    return res.json({ success: true, generated: products.length, remaining });
  } catch (err) {
    console.error('ERP generateMissingBarcodes error:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate barcodes', error: err.message });
  }
};

exports.getSellersList = async (req, res) => {
  try {
    if (req.erpUser.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }
    const sellers = await Seller.find({ approvalStatus: 'approved' })
      .select('name businessName email')
      .sort({ businessName: 1 })
      .lean();
    return res.json({ success: true, sellers });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to load sellers', error: err.message });
  }
};
