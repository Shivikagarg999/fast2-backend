const path = require('path');
const PurchaseOrder = require('../../../models/procurement/purchaseOrder');
const GoodsReceipt = require('../../../models/procurement/goodsReceipt');
const VendorPayment = require('../../../models/procurement/vendorPayment');
const PurchaseReturn = require('../../../models/procurement/purchaseReturn');
const Vendor = require('../../../models/procurement/vendor');
const Product = require('../../../models/product');
const Order = require('../../../models/order');
const { ownerCtx, ownerScope, isId, parseDay, sendError, IST_OFFSET } = require('./context');
const { vendorBalances, outstandingOf } = require('./vendorController');
const { r2 } = require('../../../utils/procurementCalc');

const monthStart = () => {
  const ist = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 7);
  return new Date(`${ist}-01T00:00:00${IST_OFFSET}`);
};

const costExpr = { $cond: [{ $gt: ['$avgCost', 0] }, '$avgCost', { $ifNull: ['$purchasePrice', 0] }] };

exports.summary = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const scope = ownerScope(ctx);
    const now = new Date();
    const [poAgg, pendingValue, grnMonth, dueAgg, paidMonth, vendorCount, stockAgg, noCost, reorderCount, latePos] = await Promise.all([
      PurchaseOrder.aggregate([{ $match: scope }, { $group: { _id: '$status', count: { $sum: 1 }, value: { $sum: '$netAmount' } } }]),
      PurchaseOrder.aggregate([
        { $match: { ...scope, status: { $in: ['approved', 'partially_received'] } } },
        { $unwind: '$items' },
        {
          $group: {
            _id: null,
            value: {
              $sum: {
                $multiply: [
                  { $max: [0, { $subtract: [{ $subtract: ['$items.quantity', '$items.receivedQty'] }, '$items.shortClosedQty'] }] },
                  { $cond: [{ $gt: ['$items.quantity', 0] }, { $divide: ['$items.grossAmount', '$items.quantity'] }, 0] },
                ],
              },
            },
          },
        },
      ]),
      GoodsReceipt.aggregate([
        { $match: { ...scope, status: 'posted', receivedDate: { $gte: monthStart() } } },
        { $group: { _id: null, value: { $sum: '$netAmount' }, count: { $sum: 1 } } },
      ]),
      GoodsReceipt.aggregate([
        { $match: { ...scope, status: 'posted', balance: { $gt: 0.009 } } },
        {
          $group: {
            _id: null,
            due: { $sum: '$balance' },
            overdue: { $sum: { $cond: [{ $lt: ['$dueDate', now] }, '$balance', 0] } },
            dueThisWeek: { $sum: { $cond: [{ $and: [{ $gte: ['$dueDate', now] }, { $lte: ['$dueDate', new Date(now.getTime() + 7 * 86400000)] }] }, '$balance', 0] } },
          },
        },
      ]),
      VendorPayment.aggregate([
        { $match: { ...scope, status: 'posted', date: { $gte: monthStart() } } },
        { $group: { _id: null, value: { $sum: '$amount' } } },
      ]),
      Vendor.countDocuments({ ...scope, status: 'running' }),
      Product.aggregate([
        { $match: { ...(ctx.productScope || {}), quantity: { $gt: 0 } } },
        { $group: { _id: null, value: { $sum: { $multiply: ['$quantity', costExpr] } }, retail: { $sum: { $multiply: ['$quantity', '$price'] } } } },
      ]),
      Product.countDocuments({ ...(ctx.productScope || {}), isActive: { $ne: false }, $or: [{ purchasePrice: { $in: [0, null] } }, { purchasePrice: { $exists: false } }] }),
      Product.countDocuments({ ...(ctx.productScope || {}), isActive: { $ne: false }, $expr: { $lte: ['$quantity', { $ifNull: ['$lowStockThreshold', 10] }] } }),
      PurchaseOrder.countDocuments({ ...scope, status: { $in: ['approved', 'partially_received'] }, expectedDelivery: { $lt: now } }),
    ]);
    const byStatus = Object.fromEntries(poAgg.map((s) => [s._id, { count: s.count, value: r2(s.value) }]));
    return res.json({
      success: true,
      owner: ctx.ownerType,
      summary: {
        poByStatus: byStatus,
        awaitingApproval: (byStatus.draft?.count || 0) + (byStatus.pending_approval?.count || 0),
        openPos: (byStatus.approved?.count || 0) + (byStatus.partially_received?.count || 0),
        latePos,
        pendingReceiptValue: r2(pendingValue[0]?.value || 0),
        purchasesThisMonth: r2(grnMonth[0]?.value || 0),
        grnsThisMonth: grnMonth[0]?.count || 0,
        payableDue: r2(dueAgg[0]?.due || 0),
        payableOverdue: r2(dueAgg[0]?.overdue || 0),
        payableThisWeek: r2(dueAgg[0]?.dueThisWeek || 0),
        paidThisMonth: r2(paidMonth[0]?.value || 0),
        activeVendors: vendorCount,
        stockValueAtCost: r2(stockAgg[0]?.value || 0),
        stockValueAtSelling: r2(stockAgg[0]?.retail || 0),
        itemsWithoutCost: noCost,
        reorderItems: reorderCount,
      },
    });
  } catch (err) {
    return sendError(res, err, 'load procurement summary');
  }
};

// Vendor outstanding with ageing by due date
exports.payables = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const now = Date.now();
    const vendors = await Vendor.find(ownerScope(ctx)).select('vendorCode name creditDays openingBalance status msme').lean();
    const balances = await vendorBalances(ctx);
    const bills = await GoodsReceipt.find({ ...ownerScope(ctx), status: 'posted', balance: { $gt: 0.009 } }).select('vendor balance dueDate').lean();
    const buckets = new Map();
    for (const b of bills) {
      const key = String(b.vendor);
      const row = buckets.get(key) || { notDue: 0, d0_30: 0, d31_60: 0, d61_90: 0, d90: 0 };
      const days = b.dueDate ? Math.floor((now - new Date(b.dueDate).getTime()) / 86400000) : 0;
      if (days < 0) row.notDue += b.balance;
      else if (days <= 30) row.d0_30 += b.balance;
      else if (days <= 60) row.d31_60 += b.balance;
      else if (days <= 90) row.d61_90 += b.balance;
      else row.d90 += b.balance;
      buckets.set(key, row);
    }
    const rows = vendors
      .map((v) => {
        const bal = balances.get(String(v._id)) || {};
        const ag = buckets.get(String(v._id)) || { notDue: 0, d0_30: 0, d31_60: 0, d61_90: 0, d90: 0 };
        return {
          _id: v._id,
          vendorCode: v.vendorCode,
          name: v.name,
          status: v.status,
          msme: !!v.msme?.registered,
          creditDays: v.creditDays,
          outstanding: outstandingOf(v, bal),
          advance: r2(bal.advance || 0),
          ...Object.fromEntries(Object.entries(ag).map(([k, val]) => [k, r2(val)])),
        };
      })
      .filter((r) => Math.abs(r.outstanding) > 0.009 || r.advance > 0.009)
      .sort((a, b) => b.outstanding - a.outstanding);
    const totals = rows.reduce(
      (t, r) => {
        ['outstanding', 'notDue', 'd0_30', 'd31_60', 'd61_90', 'd90', 'advance'].forEach((k) => (t[k] = r2(t[k] + r[k])));
        return t;
      },
      { outstanding: 0, notDue: 0, d0_30: 0, d31_60: 0, d61_90: 0, d90: 0, advance: 0 }
    );
    return res.json({ success: true, vendors: rows, totals });
  } catch (err) {
    return sendError(res, err, 'load payables');
  }
};

// Stock value at cost vs selling price, per item
exports.stockValuation = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const match = { ...(ctx.productScope || {}) };
    if (req.query.inStock !== '0') match.quantity = { $gt: 0 };
    if (req.query.category && isId(req.query.category)) match.category = new (require('mongoose').Types.ObjectId)(req.query.category);
    const rows = await Product.aggregate([
      { $match: match },
      {
        $project: {
          name: 1, itemCode: 1, quantity: 1, unit: 1, price: 1, category: 1,
          cost: costExpr,
        },
      },
      { $addFields: { costValue: { $multiply: ['$quantity', '$cost'] }, sellValue: { $multiply: ['$quantity', '$price'] } } },
      { $sort: { costValue: -1 } },
      { $limit: 2000 },
      { $lookup: { from: 'categories', localField: 'category', foreignField: '_id', as: 'cat' } },
    ]);
    const items = rows.map((r) => ({
      _id: r._id,
      itemCode: r.itemCode || `GMK-${String(r._id).slice(-6).toUpperCase()}`,
      name: r.name,
      category: r.cat?.[0]?.name || '',
      quantity: r.quantity,
      uom: r.unit || '',
      cost: r2(r.cost),
      price: r.price,
      costValue: r2(r.costValue),
      sellValue: r2(r.sellValue),
      missingCost: !(r.cost > 0),
      marginPercent: r.cost > 0 && r.price ? r2(((r.price - r.cost) / r.price) * 100) : null,
    }));
    const totals = items.reduce((t, i) => ({ costValue: r2(t.costValue + i.costValue), sellValue: r2(t.sellValue + i.sellValue), qty: t.qty + i.quantity }), { costValue: 0, sellValue: 0, qty: 0 });
    return res.json({ success: true, items, totals, missingCost: items.filter((i) => i.missingCost).length });
  } catch (err) {
    return sendError(res, err, 'load stock valuation');
  }
};

// Profit on GMKart orders delivered in a period: selling price vs current cost
exports.marginReport = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const from = parseDay(req.query.from) || monthStart();
    const to = parseDay(req.query.to, true) || new Date();
    const orderMatch = { status: 'delivered', deliveredAt: { $gte: from, $lte: to } };
    if (ctx.ownerType === 'seller') orderMatch.seller = ctx.seller;
    const rows = await Order.aggregate([
      { $match: orderMatch },
      { $unwind: '$items' },
      { $group: { _id: '$items.product', qty: { $sum: '$items.quantity' }, revenue: { $sum: { $multiply: ['$items.quantity', '$items.price'] } } } },
      { $lookup: { from: 'products', localField: '_id', foreignField: '_id', as: 'p' } },
      { $unwind: { path: '$p', preserveNullAndEmptyArrays: true } },
      ...(ctx.ownerType === 'seller' && ctx.shopId
        ? [{ $match: { $or: [{ 'p.seller': ctx.seller }, { 'p.shop': ctx.shopId }] } }]
        : ctx.ownerType === 'seller' ? [{ $match: { 'p.seller': ctx.seller } }] : []),
      {
        $project: {
          name: { $ifNull: ['$p.name', 'Deleted product'] },
          itemCode: '$p.itemCode',
          gstPercent: { $ifNull: ['$p.gstPercent', 0] },
          taxType: '$p.taxType',
          qty: 1,
          revenue: 1,
          cost: { $cond: [{ $gt: ['$p.avgCost', 0] }, '$p.avgCost', { $ifNull: ['$p.purchasePrice', 0] }] },
        },
      },
    ]);
    const items = rows.map((r) => {
      // Selling prices include GST by default — compare cost with ex-GST revenue
      const exGstRevenue = r.taxType === 'exclusive' ? r.revenue : r.revenue / (1 + (r.gstPercent || 0) / 100);
      const costTotal = r.cost * r.qty;
      return {
        _id: r._id,
        name: r.name,
        itemCode: r.itemCode || '',
        qty: r.qty,
        revenue: r2(r.revenue),
        netRevenue: r2(exGstRevenue),
        cost: r2(r.cost),
        costTotal: r2(costTotal),
        profit: r.cost > 0 ? r2(exGstRevenue - costTotal) : null,
        marginPercent: r.cost > 0 && exGstRevenue > 0 ? r2(((exGstRevenue - costTotal) / exGstRevenue) * 100) : null,
      };
    }).sort((a, b) => (b.profit ?? -Infinity) - (a.profit ?? -Infinity));
    const withCost = items.filter((i) => i.profit !== null);
    const totals = {
      revenue: r2(items.reduce((s, i) => s + i.revenue, 0)),
      netRevenue: r2(withCost.reduce((s, i) => s + i.netRevenue, 0)),
      costTotal: r2(withCost.reduce((s, i) => s + i.costTotal, 0)),
      profit: r2(withCost.reduce((s, i) => s + i.profit, 0)),
      itemsWithoutCost: items.length - withCost.length,
    };
    totals.marginPercent = totals.netRevenue > 0 ? r2((totals.profit / totals.netRevenue) * 100) : null;
    return res.json({ success: true, from, to, items, totals });
  } catch (err) {
    return sendError(res, err, 'load margin report');
  }
};

// Low stock → suggested PO quantities, grouped by preferred vendor
exports.reorderSuggestions = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const products = await Product.find({
      ...(ctx.productScope || {}),
      isActive: { $ne: false },
      $expr: { $lte: ['$quantity', { $ifNull: ['$lowStockThreshold', 10] }] },
    })
      .select('name itemCode unit quantity lowStockThreshold purchasePrice avgCost gstPercent hsnCode preferredVendor')
      .populate('preferredVendor', 'name vendorCode status')
      .limit(1000)
      .lean();
    // Quantity already on open POs
    const onOrder = await PurchaseOrder.aggregate([
      { $match: { ...ownerScope(ctx), status: { $in: ['draft', 'pending_approval', 'approved', 'partially_received'] } } },
      { $unwind: '$items' },
      { $match: { 'items.product': { $in: products.map((p) => p._id) } } },
      { $group: { _id: '$items.product', qty: { $sum: { $max: [0, { $subtract: [{ $subtract: ['$items.quantity', '$items.receivedQty'] }, '$items.shortClosedQty'] }] } } } },
    ]);
    const onOrderMap = new Map(onOrder.map((o) => [String(o._id), o.qty]));
    const groups = new Map();
    for (const p of products) {
      const threshold = p.lowStockThreshold ?? 10;
      const incoming = onOrderMap.get(String(p._id)) || 0;
      // refill to twice the threshold
      const suggested = Math.max(0, Math.ceil(threshold * 2 - (p.quantity || 0) - incoming));
      const key = p.preferredVendor?._id ? String(p.preferredVendor._id) : 'none';
      const g = groups.get(key) || { vendor: p.preferredVendor || null, items: [], value: 0 };
      const rate = p.purchasePrice || p.avgCost || 0;
      g.items.push({
        product: p._id,
        name: p.name,
        itemCode: p.itemCode || '',
        uom: p.unit || '',
        hsnCode: p.hsnCode || '',
        gstPercent: p.gstPercent || 0,
        stock: p.quantity || 0,
        threshold,
        onOrder: incoming,
        suggestedQty: suggested,
        rate,
      });
      g.value = r2(g.value + suggested * rate);
      groups.set(key, g);
    }
    const result = [...groups.values()]
      .map((g) => ({ ...g, items: g.items.sort((a, b) => a.stock - b.stock) }))
      .sort((a, b) => (a.vendor ? 0 : 1) - (b.vendor ? 0 : 1) || b.items.length - a.items.length);
    return res.json({ success: true, groups: result, totalItems: products.length });
  } catch (err) {
    return sendError(res, err, 'load reorder suggestions');
  }
};

// GST purchase register (for ITC / GSTR-2B matching)
exports.purchaseRegister = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const from = parseDay(req.query.from) || monthStart();
    const to = parseDay(req.query.to, true) || new Date();
    const grns = await GoodsReceipt.find({ ...ownerScope(ctx), status: 'posted', receivedDate: { $gte: from, $lte: to } })
      .populate('vendor', 'gstin state vendorCode')
      .sort({ receivedDate: 1 })
      .lean();
    const rows = grns.map((g) => ({
      _id: g._id,
      grnCode: g.grnCode,
      poCode: g.poCode,
      date: g.receivedDate,
      vendorCode: g.vendor?.vendorCode || '',
      vendorName: g.vendorName,
      gstin: g.vendor?.gstin || '',
      invoiceNumber: g.vendorInvoiceNumber,
      invoiceDate: g.vendorInvoiceDate,
      taxable: r2(g.afterDiscountAmount + g.otherChargesAmount),
      cgst: g.cgst,
      sgst: g.sgst,
      igst: g.igst,
      total: g.netAmount,
    }));
    const totals = rows.reduce((t, r) => {
      ['taxable', 'cgst', 'sgst', 'igst', 'total'].forEach((k) => (t[k] = r2(t[k] + r[k])));
      return t;
    }, { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 });
    if (req.query.format === 'csv') {
      const head = ['GRN', 'PO', 'Date', 'Vendor Code', 'Vendor', 'GSTIN', 'Invoice No', 'Invoice Date', 'Taxable', 'CGST', 'SGST', 'IGST', 'Total'];
      const d = (x) => (x ? new Date(x).toISOString().slice(0, 10) : '');
      const q = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
      const lines = [head.join(','), ...rows.map((r) => [r.grnCode, r.poCode, d(r.date), r.vendorCode, r.vendorName, r.gstin, r.invoiceNumber, d(r.invoiceDate), r.taxable, r.cgst, r.sgst, r.igst, r.total].map(q).join(','))];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="purchase-register-${d(from)}-to-${d(to)}.csv"`);
      return res.send('﻿' + lines.join('\r\n'));
    }
    return res.json({ success: true, from, to, rows, totals });
  } catch (err) {
    return sendError(res, err, 'load purchase register');
  }
};

// Vendor / PO / GRN attachments → ImageKit
const ALLOWED_DOC = /\.(pdf|png|jpe?g|webp|xlsx?|csv|docx?|msg|eml|txt)$/i;
exports.uploadDocument = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Choose a file' });
    if (!ALLOWED_DOC.test(req.file.originalname || '')) {
      return res.status(400).json({ success: false, message: 'Allowed: PDF, image, Excel, Word, CSV, email (.msg/.eml) files up to 5 MB' });
    }
    const imagekit = require('../../../utils/imagekit');
    const ctx = ownerCtx(req);
    const safe = path.basename(req.file.originalname).replace(/[^\w.\-]+/g, '_').slice(-80);
    const uploaded = await imagekit.upload({
      file: req.file.buffer,
      fileName: `${Date.now()}_${safe}`,
      folder: `/procurement/${ctx.ownerType === 'admin' ? 'gmkart' : ctx.ownerKey}`,
      useUniqueFileName: true,
    });
    return res.json({ success: true, url: uploaded.url, fileName: req.file.originalname });
  } catch (err) {
    return sendError(res, err, 'upload document');
  }
};
