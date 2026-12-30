const Product = require('../../models/product');
const StockLog = require('../../models/stockLog');
const GoodsReceipt = require('../../models/procurement/goodsReceipt');
const MaterialIssue = require('../../models/store/materialIssue');
const { adjustStockWithLog } = require('../../utils/erpHooks');
const { logErpAudit } = require('../../utils/erpAudit');
const { ownerCtx, ownerScope, actor, isId, escapeRegex, parseDay, nextCode, sendError } = require('./procurement/context');
const { r2, num } = require('../../utils/procurementCalc');

// POST /api/erp/store/opening — set opening stock for products (with batch/lot/expiry/rate)
exports.saveProductOpening = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { items = [] } = req.body || {};
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ success: false, message: 'Provide at least one opening stock row' });
    }

    let updated = 0;
    for (const row of items) {
      if (!isId(row.product)) continue;
      const product = await Product.findOne({ _id: row.product, ...(ctx.productScope || {}) });
      if (!product) continue;

      const qty = Math.max(0, num(row.openingQty));
      const rate = Math.max(0, num(row.rate));
      const prev = Number(product.quantity || 0);
      const delta = r2(qty - prev);

      if (delta !== 0) {
        await adjustStockWithLog({
          productId: product._id,
          delta,
          changeType: 'manual',
          changeReason: `Product Opening${row.lotNo ? ` · Lot ${row.lotNo}` : ''}`,
          changedBy: actor(req),
        });
      }
      if (rate > 0) {
        await Product.updateOne(
          { _id: product._id },
          { $set: { purchasePrice: rate, avgCost: rate } }
        );
      }
      updated += 1;
    }

    await logErpAudit({
      ctx,
      req,
      module: 'inventory',
      entity: 'product_opening',
      entryNo: `OPEN-${Date.now().toString().slice(-5)}`,
      action: 'update',
      label: `Updated opening stock for ${updated} item(s)`,
    });

    return res.json({ success: true, message: `Saved opening stock for ${updated} item(s)`, updated });
  } catch (err) {
    return sendError(res, err, 'save product opening');
  }
};

// GET /api/erp/store/issues
exports.listIssues = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const filter = { ...ownerScope(ctx) };
    if (req.query.search && String(req.query.search).trim()) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      filter.$or = [{ issueNo: rx }, { productName: rx }, { department: rx }, { issuedTo: rx }];
    }
    const issues = await MaterialIssue.find(filter).sort({ date: -1, createdAt: -1 }).limit(200).lean();
    return res.json({ success: true, issues });
  } catch (err) {
    return sendError(res, err, 'load issue register');
  }
};

// POST /api/erp/store/issues
exports.createIssue = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const b = req.body || {};
    if (!isId(b.product)) return res.status(400).json({ success: false, message: 'Select a valid product' });
    const qty = num(b.quantity);
    if (qty <= 0) return res.status(400).json({ success: false, message: 'Quantity must be greater than 0' });

    const product = await Product.findOne({ _id: b.product, ...(ctx.productScope || {}) }).lean();
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });

    const rate = num(b.rate) || product.avgCost || product.purchasePrice || product.price || 0;
    const issueNo = await nextCode(ctx, 'issue', 'ISS');

    const doc = await MaterialIssue.create({
      ...ownerScope(ctx),
      issueNo,
      date: parseDay(b.date) || new Date(),
      department: String(b.department || '').trim(),
      issuedTo: String(b.issuedTo || '').trim(),
      product: product._id,
      itemCode: product.itemCode || `GMK-${String(product._id).slice(-6).toUpperCase()}`,
      productName: product.name,
      uom: product.unit || '',
      quantity: qty,
      rate: r2(rate),
      amount: r2(qty * rate),
      remarks: String(b.remarks || '').trim(),
      status: 'posted',
      createdBy: actor(req),
    });

    await adjustStockWithLog({
      productId: product._id,
      delta: -qty,
      changeType: 'manual',
      changeReason: `Material Issue ${issueNo}${doc.department ? ` (${doc.department})` : ''}`,
      changedBy: actor(req),
    });

    await logErpAudit({
      ctx,
      req,
      module: 'inventory',
      entity: 'material_issue',
      entityId: doc._id,
      entryNo: issueNo,
      action: 'create',
      label: `${issueNo} · ${product.name} × ${qty}`,
    });

    return res.status(201).json({ success: true, message: `Material Issue ${issueNo} posted`, issue: doc });
  } catch (err) {
    return sendError(res, err, 'create material issue');
  }
};

// GET /api/erp/store/stock-aging
exports.stockAging = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const products = await Product.find(ctx.productScope || {})
      .populate('category', 'name')
      .select('name itemCode unit quantity avgCost purchasePrice price updatedAt createdAt category')
      .sort({ name: 1 })
      .limit(500)
      .lean();

    const now = Date.now();
    const rows = products.map((p) => {
      const refDate = new Date(p.updatedAt || p.createdAt).getTime();
      const days = Math.max(0, Math.floor((now - refDate) / (24 * 60 * 60 * 1000)));
      const cost = p.avgCost || p.purchasePrice || p.price || 0;
      const qty = Number(p.quantity || 0);
      const value = r2(qty * cost);
      return {
        _id: p._id,
        name: p.name,
        itemCode: p.itemCode || `GMK-${String(p._id).slice(-6).toUpperCase()}`,
        category: p.category?.name || '—',
        uom: p.unit || '—',
        quantity: qty,
        rate: r2(cost),
        value,
        ageDays: days,
        bucket0_30: days <= 30 ? value : 0,
        bucket31_60: days > 30 && days <= 60 ? value : 0,
        bucket61_90: days > 60 && days <= 90 ? value : 0,
        bucket90Plus: days > 90 ? value : 0,
      };
    });

    return res.json({ success: true, rows });
  } catch (err) {
    return sendError(res, err, 'compute stock aging');
  }
};

// GET /api/erp/store/grn-register
exports.grnItemRegister = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const grns = await GoodsReceipt.find({ ...ownerScope(ctx), status: { $ne: 'cancelled' } })
      .sort({ receivedDate: -1 })
      .limit(200)
      .lean();

    const rows = [];
    for (const g of grns) {
      for (const it of g.items || []) {
        rows.push({
          grnId: g._id,
          grnCode: g.grnCode,
          date: g.receivedDate || g.createdAt,
          vendorName: g.vendorName,
          vendorInvoiceNumber: g.vendorInvoiceNumber,
          itemCode: it.itemCode,
          name: it.name,
          uom: it.uom,
          batchNo: it.batchNo,
          expiryDate: it.expiryDate,
          receivedQty: it.receivedQty,
          acceptedQty: it.acceptedQty,
          rejectedQty: it.rejectedQty,
          rate: it.rate,
          grossAmount: it.grossAmount,
        });
      }
    }
    return res.json({ success: true, rows });
  } catch (err) {
    return sendError(res, err, 'load GRN item register');
  }
};

// GET /api/erp/store/stock-statement
exports.stockStatement = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const fromDate = parseDay(req.query.from);
    const toDate = parseDay(req.query.to, true);
    const products = await Product.find(ctx.productScope || {})
      .populate('category', 'name')
      .select('name itemCode unit quantity avgCost purchasePrice price category')
      .sort({ name: 1 })
      .limit(500)
      .lean();

    const logFilter = {};
    if (ctx.ownerType === 'seller') logFilter.seller = ctx.seller;
    if (fromDate || toDate) {
      logFilter.createdAt = {};
      if (fromDate) logFilter.createdAt.$gte = fromDate;
      if (toDate) logFilter.createdAt.$lte = toDate;
    }

    const logs = await StockLog.find(logFilter).select('product delta').lean();
    const mov = new Map();
    for (const l of logs) {
      const k = String(l.product);
      const cur = mov.get(k) || { inward: 0, outward: 0 };
      if (l.delta > 0) cur.inward = r2(cur.inward + l.delta);
      else if (l.delta < 0) cur.outward = r2(cur.outward + Math.abs(l.delta));
      mov.set(k, cur);
    }

    const rows = products.map((p) => {
      const m = mov.get(String(p._id)) || { inward: 0, outward: 0 };
      const closing = Number(p.quantity || 0);
      const opening = r2(Math.max(0, closing - m.inward + m.outward));
      const rate = r2(p.avgCost || p.purchasePrice || p.price || 0);
      return {
        _id: p._id,
        name: p.name,
        itemCode: p.itemCode || `GMK-${String(p._id).slice(-6).toUpperCase()}`,
        category: p.category?.name || '—',
        uom: p.unit || '—',
        opening,
        inward: m.inward,
        outward: m.outward,
        closing,
        rate,
        closingValue: r2(closing * rate),
      };
    });

    return res.json({ success: true, rows });
  } catch (err) {
    return sendError(res, err, 'compute material stock statement');
  }
};
