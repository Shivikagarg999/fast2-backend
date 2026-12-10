const mongoose = require('mongoose');
const Product = require('../../models/product');
const Order = require('../../models/order');
const StockLog = require('../../models/stockLog');
const Category = require('../../models/category');
const Shop = require('../../models/shop');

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

function computeSellingPrice(product) {
  const mrp = Number(product.price || 0);
  const discountPct = Number(product.discountPercentage || 0);
  if (discountPct > 0 && discountPct < 100) {
    return Number((mrp * (1 - discountPct / 100)).toFixed(2));
  }
  return mrp;
}

function formatProductRow(product) {
  const qty = Number(product.quantity || 0);
  const threshold = Number(product.lowStockThreshold ?? 10);
  const isOutOfStock = product.stockStatus === 'out-of-stock' || qty <= 0;
  const isLowStock = !isOutOfStock && qty <= threshold;

  return {
    _id: product._id,
    name: product.name,
    sku: extractPrimarySku(product),
    shop: product.shop || null,
    seller: product.seller || null,
    category: product.category || null,
    quantity: qty,
    lowStockThreshold: threshold,
    stockStatus: isOutOfStock ? 'out-of-stock' : 'in-stock',
    isLowStock,
    isOutOfStock,
    price: Number(product.price || 0),
    sellingPrice: computeSellingPrice(product),
    discountPercentage: Number(product.discountPercentage || 0),
    isActive: product.isActive !== false,
    image: product.images?.[0]?.url || '',
    updatedAt: product.updatedAt,
    createdAt: product.createdAt,
  };
}

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

exports.getInventory = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      shopId,
      categoryId,
      stockStatus,
      search,
      sortBy = 'updatedAt',
      sortOrder = 'desc',
    } = req.query;

    const filter = { ...buildSellerProductScope(req.erpUser) };

    if (req.erpUser.role === 'admin' && shopId && mongoose.Types.ObjectId.isValid(shopId)) {
      filter.shop = shopId;
    }
    if (categoryId && mongoose.Types.ObjectId.isValid(categoryId)) {
      filter.category = categoryId;
    }

    if (stockStatus === 'out-of-stock') {
      filter.$and = filter.$and || [];
      filter.$and.push({
        $or: [{ stockStatus: 'out-of-stock' }, { quantity: { $lte: 0 } }],
      });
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

    if (search && String(search).trim()) {
      const term = String(search).trim();
      const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const searchOr = [
        { name: regex },
        { 'variants.options.sku': regex },
      ];
      if (mongoose.Types.ObjectId.isValid(term)) {
        searchOr.push({ _id: term });
      }
      filter.$and = filter.$and || [];
      filter.$and.push({ $or: searchOr });
    }

    const allowedSort = {
      quantity: 'quantity',
      name: 'name',
      updatedAt: 'updatedAt',
      price: 'price',
    };
    const sortField = allowedSort[sortBy] || 'updatedAt';
    const sortDir = sortOrder === 'asc' ? 1 : -1;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [products, total] = await Promise.all([
      Product.find(filter)
        .populate('shop', 'shopName')
        .populate('category', 'name')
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
    console.error('ERP getInventory error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load inventory', error: err.message });
  }
};

exports.getInventoryDashboard = async (req, res) => {
  try {
    const scope = buildSellerProductScope(req.erpUser);

    const [totalSkus, activeSkus, inactiveSkus, outOfStockCount, lowStockCount] = await Promise.all([
      Product.countDocuments(scope),
      Product.countDocuments({ ...scope, isActive: { $ne: false } }),
      Product.countDocuments({ ...scope, isActive: false }),
      Product.countDocuments({
        ...scope,
        $or: [{ stockStatus: 'out-of-stock' }, { quantity: { $lte: 0 } }],
      }),
      Product.countDocuments({
        ...scope,
        quantity: { $gt: 0 },
        $expr: { $lte: ['$quantity', { $ifNull: ['$lowStockThreshold', 10] }] },
      }),
    ]);

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const orderMatch = {
      createdAt: { $gte: thirtyDaysAgo },
      status: { $nin: ['cancelled'] },
    };
    if (req.erpUser.role === 'seller') {
      orderMatch.seller = new mongoose.Types.ObjectId(req.erpUser.sellerId);
    }

    const salesAgg = await Order.aggregate([
      { $match: orderMatch },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.product',
          unitsSold: { $sum: '$items.quantity' },
          orderCount: { $sum: 1 },
          revenue: { $sum: { $multiply: ['$items.price', '$items.quantity'] } },
        },
      },
      { $sort: { unitsSold: -1 } },
    ]);

    const soldMap = new Map(salesAgg.map((row) => [String(row._id), row]));
    const fastIds = salesAgg.slice(0, 10).map((r) => r._id);

    const fastProductsRaw = fastIds.length
      ? await Product.find({ _id: { $in: fastIds }, ...scope })
          .populate('shop', 'shopName')
          .populate('category', 'name')
          .lean()
      : [];

    const fastProductById = new Map(fastProductsRaw.map((p) => [String(p._id), p]));
    const topFastMoving = fastIds
      .map((id) => {
        const p = fastProductById.get(String(id));
        if (!p) return null;
        const stats = soldMap.get(String(id)) || { unitsSold: 0, orderCount: 0, revenue: 0 };
        return {
          ...formatProductRow(p),
          unitsSold: stats.unitsSold,
          orderCount: stats.orderCount,
          revenue: Number(stats.revenue.toFixed(2)),
        };
      })
      .filter(Boolean);

    // Slow moving: active products with lowest 30-day sales
    const allActiveProducts = await Product.find({ ...scope, isActive: { $ne: false } })
      .populate('shop', 'shopName')
      .populate('category', 'name')
      .select('name variants shop category quantity lowStockThreshold stockStatus price discountPercentage isActive images updatedAt createdAt')
      .limit(200)
      .lean();

    const topSlowMoving = allActiveProducts
      .map((p) => {
        const stats = soldMap.get(String(p._id)) || { unitsSold: 0, orderCount: 0, revenue: 0 };
        return {
          ...formatProductRow(p),
          unitsSold: stats.unitsSold,
          orderCount: stats.orderCount,
        };
      })
      .sort((a, b) => a.unitsSold - b.unitsSold)
      .slice(0, 10);

    return res.json({
      success: true,
      stats: {
        totalSkus,
        activeSkus,
        inactiveSkus,
        lowStockCount,
        outOfStockCount,
      },
      topFastMoving,
      topSlowMoving,
    });
  } catch (err) {
    console.error('ERP getInventoryDashboard error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load inventory dashboard', error: err.message });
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
      .populate('category', 'name')
      .lean();

    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const logs = await StockLog.find({ product: product._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    return res.json({
      success: true,
      product: {
        ...formatProductRow(product),
        variants: product.variants || [],
        description: product.description || '',
        brand: product.brand || '',
        unit: product.unit || '',
        unitValue: product.unitValue || null,
      },
      logs,
    });
  } catch (err) {
    console.error('ERP getProductDetail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load product detail', error: err.message });
  }
};

exports.updateProductStock = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID' });
    }

    const { quantity, lowStockThreshold, stockStatus, changeType, changeReason } = req.body || {};
    const filter = { _id: productId, ...buildSellerProductScope(req.erpUser) };
    const product = await Product.findOne(filter);

    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const prevQty = Number(product.quantity || 0);
    const nextQty = quantity !== undefined ? Math.max(0, Number(quantity)) : prevQty;
    if (Number.isNaN(nextQty)) {
      return res.status(400).json({ success: false, message: 'Invalid quantity value' });
    }

    const nextThreshold =
      lowStockThreshold !== undefined ? Math.max(0, Number(lowStockThreshold)) : product.lowStockThreshold;
    const nextStatus =
      stockStatus && ['in-stock', 'out-of-stock'].includes(stockStatus)
        ? stockStatus
        : nextQty <= 0
          ? 'out-of-stock'
          : 'in-stock';

    await Product.updateOne(
      { _id: product._id },
      {
        $set: {
          quantity: nextQty,
          lowStockThreshold: nextThreshold,
          stockStatus: nextStatus,
        },
      }
    );

    if (nextQty !== prevQty || changeReason) {
      await StockLog.create({
        product: product._id,
        shop: product.shop || null,
        seller: product.seller || null,
        previousQuantity: prevQty,
        newQuantity: nextQty,
        delta: nextQty - prevQty,
        changeType: changeType || (nextQty > prevQty ? 'restock' : 'manual'),
        changeReason: changeReason || 'Stock updated via ERP',
        changedBy: {
          role: req.erpUser.role,
          id: req.erpUser.id,
          name: req.erpUser.name,
        },
      });
    }

    const updated = await Product.findById(product._id)
      .populate('shop', 'shopName')
      .populate('category', 'name')
      .lean();

    return res.json({
      success: true,
      message: 'Stock updated successfully',
      product: formatProductRow(updated),
    });
  } catch (err) {
    console.error('ERP updateProductStock error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update stock', error: err.message });
  }
};

exports.bulkUpdateStock = async (req, res) => {
  try {
    let { updates, csv } = req.body || {};

    if (!Array.isArray(updates) && typeof csv === 'string' && csv.trim()) {
      const lines = csv
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const parsed = [];
      for (let i = 0; i < lines.length; i++) {
        const cols = lines[i].split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
        if (i === 0 && /product|sku|id/i.test(cols[0]) && /qty|quantity|stock/i.test(cols[1] || '')) {
          continue; // skip header row
        }
        if (cols.length >= 2) {
          parsed.push({
            identifier: cols[0],
            newQuantity: Number(cols[1]),
            reason: cols[2] || 'Bulk CSV upload',
          });
        }
      }
      updates = parsed;
    }

    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ success: false, message: 'No valid stock updates provided' });
    }

    const scope = buildSellerProductScope(req.erpUser);
    const results = { updated: 0, skipped: 0, errors: [] };

    for (const row of updates) {
      const identifier = String(row.productId || row.sku || row.identifier || '').trim();
      const newQty = Number(row.newQuantity ?? row.quantity);
      if (!identifier || Number.isNaN(newQty) || newQty < 0) {
        results.skipped++;
        results.errors.push({ identifier, reason: 'Invalid identifier or quantity' });
        continue;
      }

      const query = { ...scope };
      if (mongoose.Types.ObjectId.isValid(identifier)) {
        query._id = identifier;
      } else {
        query['variants.options.sku'] = identifier;
      }

      const product = await Product.findOne(query);
      if (!product) {
        results.skipped++;
        results.errors.push({ identifier, reason: 'Product not found or outside scope' });
        continue;
      }

      const prevQty = Number(product.quantity || 0);
      const nextStatus = newQty <= 0 ? 'out-of-stock' : 'in-stock';

      await Product.updateOne(
        { _id: product._id },
        { $set: { quantity: newQty, stockStatus: nextStatus } }
      );

      await StockLog.create({
        product: product._id,
        shop: product.shop || null,
        seller: product.seller || null,
        previousQuantity: prevQty,
        newQuantity: newQty,
        delta: newQty - prevQty,
        changeType: 'bulk_upload',
        changeReason: row.reason || 'Bulk stock update',
        changedBy: {
          role: req.erpUser.role,
          id: req.erpUser.id,
          name: req.erpUser.name,
        },
      });

      results.updated++;
    }

    return res.json({
      success: true,
      message: `Updated ${results.updated} products (${results.skipped} skipped)`,
      results,
    });
  } catch (err) {
    console.error('ERP bulkUpdateStock error:', err);
    return res.status(500).json({ success: false, message: 'Bulk update failed', error: err.message });
  }
};

exports.getStockLogs = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 30,
      productId,
      shopId,
      changeType,
      startDate,
      endDate,
    } = req.query;

    const filter = {};
    if (req.erpUser.role === 'seller') {
      const or = [{ seller: req.erpUser.sellerId }];
      if (req.erpUser.shopId) or.push({ shop: req.erpUser.shopId });
      filter.$or = or;
    } else if (shopId && mongoose.Types.ObjectId.isValid(shopId)) {
      filter.shop = shopId;
    }

    if (productId && mongoose.Types.ObjectId.isValid(productId)) {
      filter.product = productId;
    }
    if (changeType) {
      filter.changeType = changeType;
    }
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
    const skip = (pageNum - 1) * limitNum;

    const [logs, total] = await Promise.all([
      StockLog.find(filter)
        .populate('product', 'name variants images')
        .populate('shop', 'shopName')
        .populate('orderId', 'orderId')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      StockLog.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      logs,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (err) {
    console.error('ERP getStockLogs error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load stock logs', error: err.message });
  }
};

exports.getStockAlerts = async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    const scope = buildSellerProductScope(req.erpUser);

    const alertFilter = {
      ...scope,
      $or: [
        { stockStatus: 'out-of-stock' },
        { quantity: { $lte: 0 } },
        { $expr: { $lte: ['$quantity', { $ifNull: ['$lowStockThreshold', 10] }] } },
      ],
    };

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [items, total, outOfStockCount, lowStockCount] = await Promise.all([
      Product.find(alertFilter)
        .populate('shop', 'shopName')
        .populate('category', 'name')
        .sort({ quantity: 1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Product.countDocuments(alertFilter),
      Product.countDocuments({ ...scope, $or: [{ stockStatus: 'out-of-stock' }, { quantity: { $lte: 0 } }] }),
      Product.countDocuments({
        ...scope,
        quantity: { $gt: 0 },
        $expr: { $lte: ['$quantity', { $ifNull: ['$lowStockThreshold', 10] }] },
      }),
    ]);

    return res.json({
      success: true,
      summary: {
        totalAlerts: total,
        outOfStockCount,
        lowStockCount,
      },
      items: items.map(formatProductRow),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (err) {
    console.error('ERP getStockAlerts error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load stock alerts', error: err.message });
  }
};

exports.exportInventoryCsv = async (req, res) => {
  try {
    const scope = buildSellerProductScope(req.erpUser);
    const products = await Product.find(scope)
      .populate('shop', 'shopName')
      .populate('category', 'name')
      .sort({ updatedAt: -1 })
      .lean();

    const headers = [
      'Product ID',
      'Product Name',
      'SKU',
      'Shop',
      'Category',
      'Current Stock',
      'Low Stock Threshold',
      'Stock Status',
      'MRP',
      'Selling Price',
      'Last Updated',
    ];

    const rows = products.map((p) => {
      const row = formatProductRow(p);
      return [
        row._id,
        row.name,
        row.sku,
        row.shop?.shopName || '',
        row.category?.name || '',
        row.quantity,
        row.lowStockThreshold,
        row.stockStatus,
        row.price,
        row.sellingPrice,
        row.updatedAt ? new Date(row.updatedAt).toISOString() : '',
      ].map(escapeCsvCell).join(',');
    });

    const csvContent = [headers.join(','), ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="gmkart-inventory.csv"');
    return res.send(csvContent);
  } catch (err) {
    console.error('ERP exportInventoryCsv error:', err);
    return res.status(500).json({ success: false, message: 'Failed to export inventory', error: err.message });
  }
};

exports.getFilterOptions = async (req, res) => {
  try {
    const categories = await Category.find({ isActive: { $ne: false } }).select('name').sort({ name: 1 }).lean();
    let shops = [];
    if (req.erpUser.role === 'admin') {
      shops = await Shop.find({}).select('shopName seller').sort({ shopName: 1 }).lean();
    }
    return res.json({ success: true, categories, shops });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to load filter options' });
  }
};
