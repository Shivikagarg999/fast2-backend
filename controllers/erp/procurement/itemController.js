const Product = require('../../../models/product');
const Vendor = require('../../../models/procurement/vendor');
const Category = require('../../../models/category');
const { ownerCtx, ownerScope, isId, escapeRegex, parsePaging, paging, sendError } = require('./context');
const { r2 } = require('../../../utils/procurementCalc');

// Item Master = GMKart products with buying details.
// Columns follow the recommended Excel layout.
const CSV_COLUMNS = [
  'Item Code',
  'Item Description',
  'Item Category',
  'Sub Category',
  'Brand',
  'UOM',
  'Barcode / EAN Code',
  'HSN Code',
  'SAC Code',
  'GST Rate',
  'Purchase Price',
  'Selling Price',
  'MRP',
  'Vendor Name',
];

const fallbackCode = (p) => p.itemCode || p.variants?.[0]?.options?.[0]?.sku || `GMK-${String(p._id).slice(-6).toUpperCase()}`;

function toRow(p) {
  const cost = p.avgCost || p.purchasePrice || 0;
  return {
    _id: p._id,
    itemCode: fallbackCode(p),
    hasItemCode: !!p.itemCode,
    name: p.name,
    image: p.images?.find((i) => i.isPrimary)?.url || p.images?.[0]?.url || '',
    category: p.category ? { _id: p.category._id, name: p.category.name } : null,
    subcategory: p.subcategory ? { _id: p.subcategory._id, name: p.subcategory.name } : null,
    brand: p.brand || '',
    uom: p.unit || '',
    unitValue: p.unitValue || null,
    barcode: p.barcode || '',
    hsnCode: p.hsnCode || '',
    sacCode: p.sacCode || '',
    gstPercent: p.gstPercent || 0,
    purchasePrice: p.purchasePrice || 0,
    avgCost: p.avgCost || 0,
    sellingPrice: p.price || 0,
    mrp: p.oldPrice || 0,
    preferredVendor: p.preferredVendor ? { _id: p.preferredVendor._id, name: p.preferredVendor.name, vendorCode: p.preferredVendor.vendorCode } : null,
    quantity: p.quantity || 0,
    lowStockThreshold: p.lowStockThreshold ?? 10,
    isActive: p.isActive !== false,
    glAccount: p.glAccount ? String(p.glAccount) : '',
    glAccountName: p.glAccountName || '',
    leadTimeDays: p.leadTimeDays || 0,
    allowableExcessPct: p.allowableExcessPct || 0,
    suom: p.suom || '',
    tuom: p.tuom || '',
    uomConversionFactor: p.uomConversionFactor ?? 1,
    isShelfLifeApplied: !!p.isShelfLifeApplied,
    isLotBatchApplied: !!p.isLotBatchApplied,
    shop: p.shop ? { _id: p.shop._id, shopName: p.shop.shopName } : null,
    // Margin on selling price, ex-GST cost vs GST-inclusive/exclusive price kept simple: price - cost
    margin: cost > 0 ? r2((p.price || 0) - cost) : null,
    marginPercent: cost > 0 && p.price ? r2((((p.price || 0) - cost) / p.price) * 100) : null,
    stockValue: r2((p.quantity || 0) * cost),
  };
}

async function itemFilter(ctx, q) {
  const and = [];
  if (Object.keys(ctx.productScope).length) and.push(ctx.productScope);
  if (q.category && isId(q.category)) and.push({ category: q.category });
  if (q.subcategory && isId(q.subcategory)) and.push({ subcategory: q.subcategory });
  if (q.vendor === 'none') and.push({ preferredVendor: null });
  else if (q.vendor && isId(q.vendor)) and.push({ preferredVendor: q.vendor });
  if (q.brand) and.push({ brand: new RegExp(escapeRegex(q.brand.trim()), 'i') });
  if (q.status === 'active') and.push({ isActive: { $ne: false } });
  if (q.status === 'inactive') and.push({ isActive: false });
  if (q.cost === 'missing') and.push({ $or: [{ purchasePrice: { $in: [0, null] } }, { purchasePrice: { $exists: false } }] });
  if (q.cost === 'set') and.push({ purchasePrice: { $gt: 0 } });
  if (q.hsn === 'missing') and.push({ $or: [{ hsnCode: { $in: [null, ''] } }, { hsnCode: { $exists: false } }] });
  if (q.stock === 'low') and.push({ $expr: { $lte: ['$quantity', { $ifNull: ['$lowStockThreshold', 10] }] } });
  if (q.stock === 'out') and.push({ quantity: { $lte: 0 } });
  if (q.shop && isId(q.shop) && ctx.ownerType === 'admin') and.push({ shop: q.shop });
  if (q.search) {
    const rx = new RegExp(escapeRegex(String(q.search).trim()), 'i');
    const or = [{ name: rx }, { itemCode: rx }, { barcode: rx }, { brand: rx }, { hsnCode: rx }, { 'variants.options.sku': rx }];
    if (isId(q.search)) or.push({ _id: q.search });
    and.push({ $or: or });
  }
  return and.length ? { $and: and } : {};
}

const SORTS = { name: 'name', itemCode: 'itemCode', price: 'price', purchasePrice: 'purchasePrice', quantity: 'quantity', createdAt: 'createdAt' };

exports.listItems = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query, 25);
    const filter = await itemFilter(ctx, req.query);
    const sortField = SORTS[req.query.sortBy] || 'name';
    const [products, total] = await Promise.all([
      Product.find(filter)
        .populate('category', 'name')
        .populate('subcategory', 'name')
        .populate('preferredVendor', 'name vendorCode')
        .populate('shop', 'shopName')
        .sort({ [sortField]: req.query.sortOrder === 'desc' ? -1 : 1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Product.countDocuments(filter),
    ]);
    const ownRows = products.map((p) => ({ ...toRow(p), isCatalog: false }));
    if (req.query.includeCatalog === '1' && ctx.ownerType === 'seller' && ownRows.length < limit) {
      const catFilter = { isActive: { $ne: false } };
      if (req.query.search && String(req.query.search).trim()) {
        const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
        catFilter.$or = [{ name: rx }, { itemCode: rx }, { barcode: rx }, { brand: rx }, { hsnCode: rx }];
      }
      const ownAll = await Product.find(ctx.productScope).select('name').lean();
      const seen = new Set(ownAll.map((p) => String(p.name || '').trim().toLowerCase()));
      const catCandidates = await Product.find(catFilter)
        .populate('category', 'name')
        .populate('subcategory', 'name')
        .sort({ name: 1 })
        .limit(50)
        .lean();
      for (const c of catCandidates) {
        if (ownRows.length >= limit) break;
        const key = String(c.name || '').trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        ownRows.push({ ...toRow(c), isCatalog: true });
      }
    }
    return res.json({ success: true, items: ownRows, pagination: paging(page, limit, total) });
  } catch (err) {
    return sendError(res, err, 'load item master');
  }
};

async function ensureProduct(ctx, id) {
  if (!isId(id)) return null;
  return Product.findOne({ _id: id, ...(ctx.productScope || {}) });
}

async function ensureVendorId(ctx, vendorId) {
  if (vendorId === null || vendorId === '' || vendorId === undefined) return null;
  if (!isId(vendorId)) throw Object.assign(new Error('Invalid vendor'), { status: 400 });
  const v = await Vendor.findOne({ _id: vendorId, ...ownerScope(ctx) }).select('_id').lean();
  if (!v) throw Object.assign(new Error('Vendor not found'), { status: 404 });
  return v._id;
}

const numOrUndef = (v) => (v === '' || v === null || v === undefined || isNaN(Number(v)) ? undefined : Math.max(0, Number(v)));

exports.updateItem = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const product = await ensureProduct(ctx, req.params.productId);
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    const b = req.body || {};
    const set = {};
    if (b.itemCode !== undefined) {
      const code = String(b.itemCode || '').trim();
      if (code) {
        const dup = await Product.findOne({ itemCode: code, _id: { $ne: product._id }, ...(ctx.productScope || {}) }).select('name').lean();
        if (dup) return res.status(409).json({ success: false, message: `Item code ${code} is already used by ${dup.name}` });
      }
      set.itemCode = code;
    }
    ['brand', 'barcode', 'hsnCode', 'sacCode'].forEach((k) => {
      if (b[k] !== undefined) set[k] = String(b[k] || '').trim();
    });
    if (b.uom !== undefined) set.unit = String(b.uom || '').trim();
    if (b.name !== undefined && String(b.name).trim()) set.name = String(b.name).trim();
    const gst = numOrUndef(b.gstPercent);
    if (gst !== undefined) {
      if (![0, 0.25, 3, 5, 12, 18, 28, 40].includes(gst)) return res.status(400).json({ success: false, message: 'GST rate must be 0, 0.25, 3, 5, 12, 18, 28 or 40' });
      set.gstPercent = gst;
    }
    const pp = numOrUndef(b.purchasePrice);
    if (pp !== undefined) set.purchasePrice = pp;
    const sp = numOrUndef(b.sellingPrice);
    if (sp !== undefined) {
      if (sp <= 0) return res.status(400).json({ success: false, message: 'Selling price must be more than 0' });
      set.price = sp;
    }
    const mrp = numOrUndef(b.mrp);
    if (mrp !== undefined) set.oldPrice = mrp;
    if (b.lowStockThreshold !== undefined) set.lowStockThreshold = Math.max(0, parseInt(b.lowStockThreshold, 10) || 0);
    if (b.preferredVendor !== undefined) set.preferredVendor = await ensureVendorId(ctx, b.preferredVendor);
    if (b.category !== undefined && isId(b.category)) set.category = b.category;
    if (b.subcategory !== undefined) set.subcategory = isId(b.subcategory) ? b.subcategory : null;
    if (b.glAccount !== undefined) {
      if (isId(b.glAccount)) {
        const GlAccount = require('../../../models/gl/account');
        const ga = await GlAccount.findById(b.glAccount).select('code name').lean();
        set.glAccount = ga ? ga._id : null;
        set.glAccountName = ga ? `${ga.code} · ${ga.name}` : '';
      } else {
        set.glAccount = null;
        set.glAccountName = '';
      }
    }
    if (b.leadTimeDays !== undefined) set.leadTimeDays = Math.max(0, parseInt(b.leadTimeDays, 10) || 0);
    if (b.allowableExcessPct !== undefined) set.allowableExcessPct = Math.max(0, Number(b.allowableExcessPct) || 0);
    if (b.suom !== undefined) set.suom = String(b.suom || '').trim();
    if (b.tuom !== undefined) set.tuom = String(b.tuom || '').trim();
    if (b.uomConversionFactor !== undefined) set.uomConversionFactor = Math.max(0.0001, Number(b.uomConversionFactor) || 1);
    if (b.isShelfLifeApplied !== undefined) set.isShelfLifeApplied = !!b.isShelfLifeApplied;
    if (b.isLotBatchApplied !== undefined) set.isLotBatchApplied = !!b.isLotBatchApplied;
    if (b.isActive !== undefined) set.isActive = !!b.isActive;

    const finalPrice = set.price ?? product.price;
    const finalMrp = set.oldPrice ?? product.oldPrice;
    if (finalMrp > 0 && finalPrice > finalMrp) {
      return res.status(400).json({ success: false, message: 'Selling price cannot be more than MRP' });
    }
    if (set.price !== undefined || set.oldPrice !== undefined) {
      set.discountPercentage = finalMrp > 0 ? Math.max(0, Math.round(((finalMrp - finalPrice) / finalMrp) * 100)) : 0;
    }

    await Product.updateOne({ _id: product._id }, { $set: set });
    const fresh = await Product.findById(product._id)
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('preferredVendor', 'name vendorCode')
      .populate('shop', 'shopName')
      .lean();
    return res.json({ success: true, message: 'Item updated', item: toRow(fresh) });
  } catch (err) {
    return sendError(res, err, 'update item');
  }
};

// Bulk: set the same preferred vendor (or GST/HSN) on many items
exports.bulkUpdateItems = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter(isId);
    if (!ids.length) return res.status(400).json({ success: false, message: 'Select at least one item' });
    const set = {};
    if (req.body.preferredVendor !== undefined) set.preferredVendor = await ensureVendorId(ctx, req.body.preferredVendor);
    if (req.body.hsnCode !== undefined) set.hsnCode = String(req.body.hsnCode || '').trim();
    const gst = numOrUndef(req.body.gstPercent);
    if (gst !== undefined) set.gstPercent = gst;
    if (!Object.keys(set).length) return res.status(400).json({ success: false, message: 'Nothing to update' });
    const r = await Product.updateMany({ _id: { $in: ids }, ...(ctx.productScope || {}) }, { $set: set });
    return res.json({ success: true, message: `${r.modifiedCount} item(s) updated` });
  } catch (err) {
    return sendError(res, err, 'bulk update items');
  }
};

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

exports.exportItems = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const filter = await itemFilter(ctx, req.query);
    const products = await Product.find(filter)
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('preferredVendor', 'name vendorCode')
      .sort({ name: 1 })
      .limit(20000)
      .lean();
    const lines = [CSV_COLUMNS.join(',')];
    for (const p of products) {
      const r = toRow(p);
      lines.push(
        [
          r.itemCode,
          r.name,
          r.category?.name || '',
          r.subcategory?.name || '',
          r.brand,
          r.uom,
          r.barcode,
          r.hsnCode,
          r.sacCode,
          r.gstPercent,
          r.purchasePrice || '',
          r.sellingPrice,
          r.mrp || '',
          r.preferredVendor?.name || '',
        ].map(csvCell).join(',')
      );
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="item-master-${Date.now()}.csv"`);
    // BOM so Excel opens ₹ / Hindi names correctly
    return res.send('﻿' + lines.join('\r\n'));
  } catch (err) {
    return sendError(res, err, 'export item master');
  }
};

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

// Update existing GMKart products from the Item Master sheet. Products are not
// created here — they come from GMKart. Rows match by Item Code, then barcode,
// then exact name.
exports.importItems = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!req.file) return res.status(400).json({ success: false, message: 'Upload the item master CSV file' });
    const rows = parseCsv(req.file.buffer.toString('utf8').replace(/^﻿/, ''));
    if (rows.length < 2) return res.status(400).json({ success: false, message: 'The file has no rows' });
    const header = rows[0].map((h) => h.trim().toLowerCase());
    const col = (name) => header.indexOf(name.toLowerCase());
    if (col('Item Code') < 0 && col('Barcode / EAN Code') < 0 && col('Item Description') < 0) {
      return res.status(400).json({ success: false, message: `Header must use the Item Master columns: ${CSV_COLUMNS.join(', ')}` });
    }
    const dryRun = req.query.dryRun === '1' || req.body?.dryRun === 'true';

    const vendors = await Vendor.find(ownerScope(ctx)).select('name alias vendorCode').lean();
    const vendorByName = new Map();
    vendors.forEach((v) => {
      [v.name, v.alias, v.vendorCode].filter(Boolean).forEach((k) => vendorByName.set(String(k).trim().toLowerCase(), v._id));
    });
    const categories = await Category.find({}).select('name').lean();
    const categoryByName = new Map(categories.map((c) => [String(c.name).trim().toLowerCase(), c._id]));

    const results = { matched: 0, updated: 0, skipped: 0, errors: [] };
    const scope = ctx.productScope || {};
    const get = (r, name) => {
      const i = col(name);
      return i >= 0 ? String(r[i] ?? '').trim() : undefined;
    };

    for (let i = 1; i < rows.length; i += 1) {
      const r = rows[i];
      const line = i + 1;
      const code = get(r, 'Item Code');
      const barcode = get(r, 'Barcode / EAN Code');
      const name = get(r, 'Item Description');
      let product = null;
      if (code) {
        product = await Product.findOne({ ...scope, itemCode: code }).select('_id price oldPrice').lean();
        if (!product && /^GMK-[0-9A-F]{6}$/i.test(code)) {
          // exported fallback code (last 6 of the id)
          const cands = await Product.find({ ...scope, itemCode: { $in: [null, ''] }, name: name || { $exists: true } }).select('_id price oldPrice').lean();
          product = cands.find((p) => String(p._id).slice(-6).toUpperCase() === code.slice(4).toUpperCase()) || null;
        }
      }
      if (!product && barcode) product = await Product.findOne({ ...scope, barcode }).select('_id price oldPrice').lean();
      if (!product && name) product = await Product.findOne({ ...scope, name: new RegExp(`^${escapeRegex(name)}$`, 'i') }).select('_id price oldPrice').lean();
      if (!product) {
        results.skipped += 1;
        results.errors.push({ line, message: `No GMKart product found for "${code || barcode || name}"` });
        continue;
      }
      results.matched += 1;

      const set = {};
      const err = (m) => results.errors.push({ line, message: m });
      if (code && !/^GMK-[0-9A-F]{6}$/i.test(code)) set.itemCode = code;
      const brand = get(r, 'Brand');
      if (brand) set.brand = brand;
      const uom = get(r, 'UOM');
      if (uom) set.unit = uom;
      if (barcode) set.barcode = barcode;
      const hsn = get(r, 'HSN Code');
      if (hsn) set.hsnCode = hsn;
      const sac = get(r, 'SAC Code');
      if (sac) set.sacCode = sac;
      const gstRaw = get(r, 'GST Rate');
      if (gstRaw) {
        const gst = Number(gstRaw.replace('%', ''));
        if ([0, 0.25, 3, 5, 12, 18, 28, 40].includes(gst)) set.gstPercent = gst;
        else err(`GST Rate "${gstRaw}" is not a valid slab`);
      }
      const num = (label) => {
        const raw = get(r, label);
        if (!raw) return undefined;
        const n = Number(raw.replace(/[₹,\s]/g, ''));
        if (isNaN(n) || n < 0) {
          err(`${label} "${raw}" is not a number`);
          return undefined;
        }
        return n;
      };
      const pp = num('Purchase Price');
      if (pp !== undefined) set.purchasePrice = pp;
      const sp = num('Selling Price');
      if (sp !== undefined && sp > 0) set.price = sp;
      const mrp = num('MRP');
      if (mrp !== undefined) set.oldPrice = mrp;
      const finalPrice = set.price ?? product.price;
      const finalMrp = set.oldPrice ?? product.oldPrice;
      if (finalMrp > 0 && finalPrice > finalMrp) {
        err('Selling Price is more than MRP — prices not changed');
        delete set.price;
        delete set.oldPrice;
      } else if (set.price !== undefined || set.oldPrice !== undefined) {
        set.discountPercentage = finalMrp > 0 ? Math.max(0, Math.round(((finalMrp - finalPrice) / finalMrp) * 100)) : 0;
      }
      const cat = get(r, 'Item Category');
      if (cat) {
        const id = categoryByName.get(cat.toLowerCase());
        if (id) set.category = id;
        else err(`Category "${cat}" not found — category not changed`);
      }
      const vName = get(r, 'Vendor Name');
      if (vName) {
        const id = vendorByName.get(vName.toLowerCase());
        if (id) set.preferredVendor = id;
        else err(`Vendor "${vName}" not found in Vendor Master — vendor not set`);
      }
      if (Object.keys(set).length) {
        if (!dryRun) await Product.updateOne({ _id: product._id }, { $set: set });
        results.updated += 1;
      }
    }
    return res.json({
      success: true,
      dryRun,
      message: `${dryRun ? 'Checked' : 'Updated'} ${results.updated} item(s); ${results.skipped} row(s) skipped`,
      ...results,
      errors: results.errors.slice(0, 200),
    });
  } catch (err) {
    return sendError(res, err, 'import item master');
  }
};

exports.itemTemplate = (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="item-master-template.csv"');
  res.send('﻿' + CSV_COLUMNS.join(',') + '\r\n');
};

exports.listCatalog = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { search, category, page = 1, limit = 30 } = req.query;
    const filter = { isActive: { $ne: false } };
    if (category && isId(category)) filter.category = category;
    if (search && String(search).trim()) {
      const rx = new RegExp(escapeRegex(String(search).trim()), 'i');
      filter.$or = [{ name: rx }, { brand: rx }, { hsnCode: rx }, { itemCode: rx }];
    }

    const ownProducts = Object.keys(ctx.productScope).length
      ? await Product.find(ctx.productScope).select('name').lean()
      : [];
    const ownNames = new Set(ownProducts.map((p) => String(p.name || '').trim().toLowerCase()));

    const all = await Product.find(filter)
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .sort({ name: 1 })
      .lean();

    // Deduplicate GMKart catalog by normalized name so user sees 1 canonical entry per product
    const seen = new Set();
    const unique = [];
    for (const p of all) {
      const key = String(p.name || '').trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      unique.push({
        ...toRow(p),
        alreadySynced: ownNames.has(key),
      });
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
    const total = unique.length;
    const items = unique.slice((pageNum - 1) * limitNum, pageNum * limitNum);

    return res.json({
      success: true,
      items,
      pagination: paging(pageNum, limitNum, total),
    });
  } catch (err) {
    return sendError(res, err, 'load GMKart catalog');
  }
};

exports.syncFromCatalog = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (ctx.ownerType !== 'seller') {
      return res.json({ success: true, synced: 0, skipped: 0, message: 'Admin already has access to all GMKart products' });
    }

    const { productIds = [], syncAll = false } = req.body || {};
    const query = syncAll
      ? { isActive: { $ne: false } }
      : { _id: { $in: Array.isArray(productIds) ? productIds.filter(isId) : [] } };

    const sourceProducts = await Product.find(query).lean();
    if (!sourceProducts.length) {
      return res.status(400).json({ success: false, message: 'No GMKart catalog products selected' });
    }

    const ownProducts = await Product.find(ctx.productScope).lean();
    const ownByName = new Map(ownProducts.map((p) => [String(p.name || '').trim().toLowerCase(), p]));

    let synced = 0;
    let skipped = 0;
    const resultItems = [];

    for (const src of sourceProducts) {
      const key = String(src.name || '').trim().toLowerCase();
      if (!key) {
        skipped += 1;
        continue;
      }
      if (ownByName.has(key)) {
        skipped += 1;
        resultItems.push(ownByName.get(key));
        continue;
      }

      const created = await Product.create({
        name: src.name,
        description: src.description || '',
        brand: src.brand || '',
        category: src.category,
        subcategory: src.subcategory || undefined,
        tags: Array.isArray(src.tags) ? src.tags : [],
        price: src.price || 0,
        oldPrice: src.oldPrice || 0,
        discountPercentage: src.discountPercentage || 0,
        purchasePrice: src.purchasePrice || 0,
        avgCost: src.avgCost || 0,
        hsnCode: src.hsnCode || '',
        sacCode: src.sacCode || '',
        gstPercent: src.gstPercent || 0,
        taxType: src.taxType || 'inclusive',
        unit: src.unit || 'piece',
        unitValue: src.unitValue ?? undefined,
        seller: ctx.seller,
        shop: ctx.shopId || undefined,
        quantity: 0,
        stockStatus: 'out-of-stock',
        lowStockThreshold: src.lowStockThreshold ?? 10,
        weight: src.weight ?? undefined,
        weightUnit: src.weightUnit || 'g',
        images: Array.isArray(src.images) ? src.images : [],
        isActive: true,
      });
      ownByName.set(key, created);
      resultItems.push(created);
      synced += 1;
    }

    return res.json({
      success: true,
      synced,
      skipped,
      items: resultItems.map(toRow),
      message: `Synced ${synced} product(s) from GMKart catalog (${skipped} already in your Item Master)`,
    });
  } catch (err) {
    return sendError(res, err, 'sync GMKart catalog');
  }
};

exports.CSV_COLUMNS = CSV_COLUMNS;
exports.toRow = toRow;
