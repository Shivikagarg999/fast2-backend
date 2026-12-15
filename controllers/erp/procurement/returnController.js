const GoodsReceipt = require('../../../models/procurement/goodsReceipt');
const PurchaseReturn = require('../../../models/procurement/purchaseReturn');
const Product = require('../../../models/product');
const { adjustStockWithLog } = require('../../../utils/erpHooks');
const {
  ownerCtx, ownerScope, actor, isId, escapeRegex, parsePaging, paging, parseDay, dateRange, nextCode, sendError, httpError,
} = require('./context');
const { computeLine, computeTotals, r2, num } = require('../../../utils/procurementCalc');

const payStatus = (due, paid) => (paid <= 0.009 ? 'unpaid' : paid + 0.009 >= due ? 'paid' : 'partial');

// Purchase return / debit note against a GRN
exports.createReturn = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const body = req.body || {};
    if (!isId(body.grn)) return res.status(400).json({ success: false, message: 'Select the GRN the goods came in on' });
    const grn = await GoodsReceipt.findOne({ _id: body.grn, ...ownerScope(ctx) });
    if (!grn) return res.status(404).json({ success: false, message: 'GRN not found' });
    if (grn.status !== 'posted') return res.status(409).json({ success: false, message: 'This GRN is cancelled' });

    const byId = new Map(grn.items.map((i) => [String(i._id), i]));
    const lines = [];
    for (const raw of Array.isArray(body.items) ? body.items : []) {
      const it = byId.get(String(raw.grnItem));
      if (!it) throw httpError(400, 'An item does not belong to this GRN');
      const q = r2(num(raw.quantity));
      if (q <= 0) continue;
      const canReturn = r2((it.acceptedQty || 0) - (it.returnedQty || 0));
      if (q > canReturn + 0.0001) throw httpError(400, `${it.name}: only ${canReturn} can be returned`);
      if (it.product) {
        const p = await Product.findById(it.product).select('name quantity').lean();
        if (p && (p.quantity || 0) < q) throw httpError(409, `${p.name}: only ${p.quantity} in stock, can't send back ${q}`);
      }
      const discountAmount = it.discountPercent ? 0 : it.acceptedQty ? (it.discountAmount * q) / it.acceptedQty : 0;
      const calc = computeLine({ quantity: q, rate: it.rate, discountPercent: it.discountPercent, discountAmount, gstPercent: it.gstPercent });
      lines.push({
        grnItem: it._id,
        product: it.product,
        name: it.name,
        hsnCode: it.hsnCode,
        uom: it.uom,
        quantity: q,
        ...calc,
        reason: String(raw.reason || '').trim(),
      });
    }
    if (!lines.length) return res.status(400).json({ success: false, message: 'Enter the quantity to return for at least one item' });

    const totals = computeTotals(lines, [], grn.interState);
    const adjusted = r2(Math.min(grn.balance, totals.netAmount));
    const returnCode = await nextCode(ctx, 'purchase_return', 'PR');

    for (const l of lines) {
      const it = byId.get(String(l.grnItem));
      it.returnedQty = r2((it.returnedQty || 0) + l.quantity);
    }
    grn.returnedAmount = r2((grn.returnedAmount || 0) + totals.netAmount);
    grn.balance = r2(Math.max(0, grn.balance - adjusted));
    grn.paymentStatus = payStatus(grn.netAmount - grn.returnedAmount, grn.amountPaid);
    if (grn.balance <= 0.009 && grn.amountPaid <= 0.009) grn.paymentStatus = 'paid';
    grn.increment();
    try {
      await grn.save();
    } catch (e) {
      if (e.name === 'VersionError') throw httpError(409, 'This GRN was just changed — reload and try again');
      throw e;
    }

    const doc = await PurchaseReturn.create({
      ...ownerScope(ctx),
      returnCode,
      grn: grn._id,
      grnCode: grn.grnCode,
      vendor: grn.vendor,
      vendorName: grn.vendorName,
      returnDate: parseDay(body.returnDate) || new Date(),
      debitNoteNumber: String(body.debitNoteNumber || returnCode).trim(),
      interState: grn.interState,
      items: lines,
      ...totals,
      adjustedAgainstBill: adjusted,
      vendorCredit: r2(totals.netAmount - adjusted),
      notes: String(body.notes || ''),
      createdBy: actor(req),
    });
    for (const l of lines) {
      if (!l.product) continue;
      await adjustStockWithLog({
        productId: l.product,
        delta: -l.quantity,
        changeType: 'purchase_return',
        changeReason: `Return ${returnCode} to ${grn.vendorName}${l.reason ? ` (${l.reason})` : ''}`,
        changedBy: actor(req),
      });
    }
    return res.status(201).json({
      success: true,
      message: `${returnCode}: ₹${totals.netAmount} debit note${doc.vendorCredit > 0 ? ` (₹${doc.vendorCredit} as vendor credit — bill was already paid)` : ''}, stock reduced`,
      purchaseReturn: doc,
    });
  } catch (err) {
    return sendError(res, err, 'post purchase return');
  }
};

exports.listReturns = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query);
    const filter = { ...ownerScope(ctx), ...dateRange(req.query, 'returnDate') };
    if (req.query.vendor && isId(req.query.vendor)) filter.vendor = req.query.vendor;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.grn && isId(req.query.grn)) filter.grn = req.query.grn;
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      filter.$or = [{ returnCode: rx }, { grnCode: rx }, { vendorName: rx }, { debitNoteNumber: rx }, { 'items.name': rx }];
    }
    const [rows, total, sums] = await Promise.all([
      PurchaseReturn.find(filter).sort({ returnDate: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      PurchaseReturn.countDocuments(filter),
      PurchaseReturn.aggregate([{ $match: { ...filter, status: 'posted' } }, { $group: { _id: null, value: { $sum: '$netAmount' } } }]),
    ]);
    return res.json({ success: true, returns: rows, totalValue: r2(sums[0]?.value || 0), pagination: paging(page, limit, total) });
  } catch (err) {
    return sendError(res, err, 'load purchase returns');
  }
};

exports.getReturn = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid ID' });
    const doc = await PurchaseReturn.findOne({ _id: req.params.id, ...ownerScope(ctx) })
      .populate('vendor', 'vendorCode name gstin state addresses')
      .lean();
    if (!doc) return res.status(404).json({ success: false, message: 'Purchase return not found' });
    return res.json({ success: true, purchaseReturn: doc });
  } catch (err) {
    return sendError(res, err, 'load purchase return');
  }
};

exports.cancelReturn = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid ID' });
    const doc = await PurchaseReturn.findOne({ _id: req.params.id, ...ownerScope(ctx) });
    if (!doc) return res.status(404).json({ success: false, message: 'Purchase return not found' });
    if (doc.status === 'cancelled') return res.status(409).json({ success: false, message: 'Already cancelled' });
    const grn = await GoodsReceipt.findById(doc.grn);
    if (grn) {
      const byId = new Map(grn.items.map((i) => [String(i._id), i]));
      for (const l of doc.items) {
        const it = byId.get(String(l.grnItem));
        if (it) it.returnedQty = Math.max(0, r2((it.returnedQty || 0) - l.quantity));
      }
      grn.returnedAmount = Math.max(0, r2((grn.returnedAmount || 0) - doc.netAmount));
      if (grn.status === 'posted') grn.balance = r2(grn.balance + doc.adjustedAgainstBill);
      grn.paymentStatus = payStatus(grn.netAmount - grn.returnedAmount, grn.amountPaid);
      await grn.save();
    }
    for (const l of doc.items) {
      if (!l.product) continue;
      await adjustStockWithLog({
        productId: l.product,
        delta: l.quantity,
        changeType: 'purchase_return_cancelled',
        changeReason: `Return ${doc.returnCode} cancelled`,
        changedBy: actor(req),
      });
    }
    doc.status = 'cancelled';
    doc.notes = [doc.notes, `Cancelled: ${String(req.body?.reason || '').trim() || 'no reason given'}`].filter(Boolean).join(' · ');
    await doc.save();
    return res.json({ success: true, message: `${doc.returnCode} cancelled — stock added back`, purchaseReturn: doc });
  } catch (err) {
    return sendError(res, err, 'cancel purchase return');
  }
};
