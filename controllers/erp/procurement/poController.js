const mongoose = require('mongoose');
const PurchaseOrder = require('../../../models/procurement/purchaseOrder');
const GoodsReceipt = require('../../../models/procurement/goodsReceipt');
const Vendor = require('../../../models/procurement/vendor');
const Product = require('../../../models/product');
const Shop = require('../../../models/shop');
const {
  ownerCtx, ownerScope, actor, isId, escapeRegex, parsePaging, paging, parseDay, dateRange, nextCode, sendError, httpError,
} = require('./context');
const { computeLine, computeCharges, computeTotals, isInterState, r2, num } = require('../../../utils/procurementCalc');

const EDITABLE = ['draft', 'pending_approval', 'approved'];
const RECEIVABLE = ['approved', 'partially_received'];

// Where goods are delivered: seller → their shop; admin → chosen shop or typed address
async function resolveDeliverTo(ctx, body) {
  const d = body.deliverTo || {};
  const shopId = ctx.ownerType === 'seller' ? ctx.shopId : isId(d.shop) ? d.shop : null;
  if (shopId) {
    const shop = await Shop.findById(shopId).select('shopName address seller').populate('seller', 'gstNumber').lean();
    if (shop) {
      const a = shop.address || {};
      const addr = typeof a === 'string' ? a : [a.street || a.addressLine || a.line1, a.city, a.state, a.pincode || a.pinCode].filter(Boolean).join(', ');
      return {
        shop: shop._id,
        name: d.name || shop.shopName || '',
        address: d.address || addr,
        state: d.state || (typeof a === 'object' ? a.state : '') || '',
        gstin: String(d.gstin || shop.seller?.gstNumber || '').toUpperCase(),
      };
    }
  }
  return {
    shop: null,
    name: String(d.name || (ctx.ownerType === 'admin' ? 'GMKart' : '')).trim(),
    address: String(d.address || '').trim(),
    state: String(d.state || '').trim(),
    gstin: String(d.gstin || '').trim().toUpperCase(),
  };
}

// Build items + totals from the request; checks products belong to this owner.
async function buildPoContent(ctx, body, vendor, deliverTo, existing = null) {
  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (!rawItems.length) throw httpError(400, 'Add at least one item');
  const productIds = rawItems.map((i) => i.product).filter(isId);
  const products = productIds.length
    ? await Product.find({ _id: { $in: productIds }, ...(ctx.productScope || {}) }).select('name itemCode hsnCode unit gstPercent').lean()
    : [];
  const pmap = new Map(products.map((p) => [String(p._id), p]));
  const prevById = new Map((existing?.items || []).map((i) => [String(i._id), i]));

  const items = rawItems.map((raw, idx) => {
    const product = isId(raw.product) ? pmap.get(String(raw.product)) : null;
    if (!product) throw httpError(400, `Line ${idx + 1}: pick the item from Item Master — items can't be typed in by hand`);
    const name = String(raw.name || product?.name || '').trim();
    if (!name) throw httpError(400, `Line ${idx + 1}: item name is required`);
    if (!(num(raw.quantity) > 0)) throw httpError(400, `Line ${idx + 1} (${name}): quantity must be more than 0`);
    const calc = computeLine({ ...raw, gstPercent: raw.gstPercent ?? product?.gstPercent ?? 0 });
    const prev = raw._id && prevById.get(String(raw._id));
    if (prev && num(raw.quantity) < (prev.receivedQty || 0)) {
      throw httpError(400, `Line ${idx + 1} (${name}): quantity can't be less than already received (${prev.receivedQty})`);
    }
    return {
      ...(prev ? { _id: prev._id } : {}),
      product: product?._id || null,
      itemCode: String(raw.itemCode || product?.itemCode || '').trim(),
      name,
      hsnCode: String(raw.hsnCode || product?.hsnCode || '').trim(),
      uom: String(raw.uom || product?.unit || '').trim(),
      specification: String(raw.specification || '').trim(),
      quantity: num(raw.quantity),
      ...calc,
      receivedQty: prev?.receivedQty || 0,
      rejectedQty: prev?.rejectedQty || 0,
      shortClosedQty: prev?.shortClosedQty || 0,
    };
  });
  // Lines that already received goods can't be dropped
  for (const prev of existing?.items || []) {
    if ((prev.receivedQty || 0) > 0 && !items.some((i) => String(i._id) === String(prev._id))) {
      throw httpError(400, `"${prev.name}" already has goods received and can't be removed`);
    }
  }
  const otherCharges = computeCharges(body.otherCharges);
  const interState = body.interState !== undefined && body.interState !== null && body.interState !== ''
    ? !!body.interState
    : isInterState({ vendorGstin: vendor.gstin, vendorState: vendor.state, ourGstin: deliverTo.gstin, ourState: deliverTo.state });
  return { items, otherCharges, interState, ...computeTotals(items, otherCharges, interState) };
}

function vendorSnapshot(vendor) {
  const addr = vendor.addresses?.find((a) => a.isDefault) || vendor.addresses?.[0];
  return {
    vendorCode: vendor.vendorCode,
    name: vendor.name,
    gstin: vendor.gstin || addr?.gstin || '',
    state: vendor.state || addr?.state || '',
    address: addr ? [addr.line, addr.city, addr.state, addr.pincode].filter(Boolean).join(', ') : '',
    email: vendor.contacts?.[0]?.email || '',
    phone: vendor.contacts?.[0]?.phone || '',
  };
}

const cleanDocs = (docs) =>
  (Array.isArray(docs) ? docs : [])
    .filter((d) => d && String(d.name || '').trim() && String(d.url || '').trim())
    .map((d) => ({ name: String(d.name).trim(), url: String(d.url).trim(), fileName: String(d.fileName || '') }));

async function loadVendor(ctx, id) {
  if (!isId(id)) throw httpError(400, 'Select a vendor');
  const vendor = await Vendor.findOne({ _id: id, ...ownerScope(ctx) }).lean();
  if (!vendor) throw httpError(404, 'Vendor not found');
  if (vendor.status === 'blocked' || vendor.status === 'inactive') {
    throw httpError(400, `Vendor ${vendor.name} is ${vendor.status} — activate it first`);
  }
  return vendor;
}

async function findPo(ctx, id) {
  if (!isId(id)) throw httpError(400, 'Invalid purchase order ID');
  const po = await PurchaseOrder.findOne({ _id: id, ...ownerScope(ctx) });
  if (!po) throw httpError(404, 'Purchase order not found');
  return po;
}
exports.findPo = findPo;

// Rejected goods are sent again by the vendor, so they stay pending
const pendingQty = (i) => Math.max(0, (i.quantity || 0) - (i.receivedQty || 0) - (i.shortClosedQty || 0));
exports.pendingQty = pendingQty;

exports.listPos = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query);
    const filter = { ...ownerScope(ctx), ...dateRange(req.query, 'poDate') };
    if (req.query.status === 'open') filter.status = { $in: RECEIVABLE };
    else if (req.query.status) filter.status = req.query.status;
    if (req.query.vendor && isId(req.query.vendor)) filter.vendor = req.query.vendor;
    if (req.query.poType) filter.poType = req.query.poType;
    if (req.query.overdue === '1') {
      filter.status = { $in: RECEIVABLE };
      filter.expectedDelivery = { $lt: new Date() };
    }
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      filter.$or = [{ poCode: rx }, { 'vendorSnapshot.name': rx }, { 'vendorSnapshot.vendorCode': rx }, { 'items.name': rx }];
    }
    const [pos, total, sums] = await Promise.all([
      PurchaseOrder.find(filter)
        .select('-items.specification -documents -terms')
        .sort({ poDate: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      PurchaseOrder.countDocuments(filter),
      PurchaseOrder.aggregate([{ $match: filter }, { $group: { _id: null, value: { $sum: '$netAmount' } } }]),
    ]);
    const rows = pos.map((p) => {
      const ordered = p.items.reduce((s, i) => s + (i.quantity || 0), 0);
      const received = p.items.reduce((s, i) => s + (i.receivedQty || 0), 0);
      return {
        ...p,
        items: undefined,
        itemCount: p.items.length,
        orderedQty: ordered,
        receivedQty: received,
        receivedPercent: ordered ? Math.round((received / ordered) * 100) : 0,
      };
    });
    return res.json({ success: true, purchaseOrders: rows, totalValue: r2(sums[0]?.value || 0), pagination: paging(page, limit, total) });
  } catch (err) {
    return sendError(res, err, 'load purchase orders');
  }
};

exports.createPo = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const body = req.body || {};
    const vendor = await loadVendor(ctx, body.vendor);
    const deliverTo = await resolveDeliverTo(ctx, body);
    const content = await buildPoContent(ctx, body, vendor, deliverTo);
    const poDate = parseDay(body.poDate) || new Date();
    const po = await PurchaseOrder.create({
      ...ownerScope(ctx),
      poCode: await nextCode(ctx, 'po', 'PO'),
      poType: body.poType || 'goods',
      poDate,
      validTill: parseDay(body.validTill, true),
      expectedDelivery: parseDay(body.expectedDelivery, true),
      category: isId(body.category) ? body.category : null,
      vendor: vendor._id,
      vendorSnapshot: vendorSnapshot(vendor),
      deliverTo,
      paymentTerms: String(body.paymentTerms || (vendor.creditDays ? `${vendor.creditDays} days credit` : '')).trim(),
      ...content,
      status: 'draft',
      terms: String(body.terms || ''),
      notes: String(body.notes || ''),
      documents: cleanDocs(body.documents),
      createdBy: actor(req),
      updatedBy: actor(req),
    });
    return res.status(201).json({ success: true, message: `Purchase order ${po.poCode} saved as draft`, purchaseOrder: po });
  } catch (err) {
    return sendError(res, err, 'create purchase order');
  }
};

exports.getPo = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const po = await findPo(ctx, req.params.id);
    await po.populate([
      { path: 'vendor', select: 'vendorCode name gstin state creditDays contacts addresses bankAccounts status' },
      { path: 'category', select: 'name' },
      { path: 'items.product', select: 'name images quantity itemCode barcode price' },
    ]);
    const grns = await GoodsReceipt.find({ purchaseOrder: po._id, ...ownerScope(ctx) })
      .select('grnCode receivedDate vendorInvoiceNumber netAmount balance amountPaid paymentStatus status matching.status qcStatus')
      .sort({ receivedDate: -1 })
      .lean();
    const obj = po.toObject();
    obj.items = obj.items.map((i) => ({ ...i, pendingQty: pendingQty(i) }));
    return res.json({ success: true, purchaseOrder: obj, grns });
  } catch (err) {
    return sendError(res, err, 'load purchase order');
  }
};

exports.updatePo = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const po = await findPo(ctx, req.params.id);
    if (!EDITABLE.includes(po.status) && !(po.status === 'partially_received')) {
      return res.status(409).json({ success: false, message: `A ${po.status.replace('_', ' ')} purchase order can't be edited` });
    }
    const body = req.body || {};
    const hasReceipts = po.items.some((i) => i.receivedQty > 0);
    if (hasReceipts && body.vendor && String(body.vendor) !== String(po.vendor)) {
      return res.status(409).json({ success: false, message: 'Vendor can’t be changed after goods are received' });
    }
    const vendor = await loadVendor(ctx, body.vendor || po.vendor);
    const deliverTo = await resolveDeliverTo(ctx, { deliverTo: body.deliverTo || po.deliverTo });
    const content = await buildPoContent(ctx, body, vendor, deliverTo, po);

    const wasApproved = ['approved', 'partially_received'].includes(po.status);
    Object.assign(po, {
      poType: body.poType || po.poType,
      poDate: parseDay(body.poDate) || po.poDate,
      validTill: body.validTill !== undefined ? parseDay(body.validTill, true) : po.validTill,
      expectedDelivery: body.expectedDelivery !== undefined ? parseDay(body.expectedDelivery, true) : po.expectedDelivery,
      category: body.category !== undefined ? (isId(body.category) ? body.category : null) : po.category,
      vendor: vendor._id,
      vendorSnapshot: vendorSnapshot(vendor),
      deliverTo,
      paymentTerms: body.paymentTerms !== undefined ? String(body.paymentTerms) : po.paymentTerms,
      ...content,
      terms: body.terms !== undefined ? String(body.terms) : po.terms,
      notes: body.notes !== undefined ? String(body.notes) : po.notes,
      documents: body.documents !== undefined ? cleanDocs(body.documents) : po.documents,
      updatedBy: actor(req),
    });
    // Changing an approved PO makes a new version that needs approval again
    if (wasApproved) {
      po.version += 1;
      if (!hasReceipts) {
        po.status = 'pending_approval';
        po.approvedBy = null;
        po.approvedAt = null;
      }
    }
    await po.save();
    return res.json({
      success: true,
      message: wasApproved ? `PO ${po.poCode} updated (version ${po.version})${hasReceipts ? '' : ' — needs approval again'}` : `PO ${po.poCode} updated`,
      purchaseOrder: po,
    });
  } catch (err) {
    return sendError(res, err, 'update purchase order');
  }
};

exports.submitPo = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const po = await findPo(ctx, req.params.id);
    if (po.status !== 'draft') return res.status(409).json({ success: false, message: 'Only a draft can be sent for approval' });
    po.status = 'pending_approval';
    po.updatedBy = actor(req);
    await po.save();
    return res.json({ success: true, message: `PO ${po.poCode} sent for approval`, purchaseOrder: po });
  } catch (err) {
    return sendError(res, err, 'submit purchase order');
  }
};

exports.approvePo = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const po = await findPo(ctx, req.params.id);
    if (!['draft', 'pending_approval'].includes(po.status)) {
      return res.status(409).json({ success: false, message: `PO is already ${po.status.replace('_', ' ')}` });
    }
    // Admin-owned POs: an admin role without order/purchase rights can't approve
    if (ctx.ownerType === 'admin') {
      const role = req.admin?.role;
      const perms = role?.permissions || [];
      const ok = role?.name === 'super_admin' || perms.includes('*') || perms.some((p) => /(purchase|procure|inventory|erp)/i.test(p));
      if (!ok) return res.status(403).json({ success: false, message: 'Your admin role cannot approve purchase orders' });
    }
    po.status = 'approved';
    po.approvedBy = actor(req);
    po.approvedAt = new Date();
    po.updatedBy = actor(req);
    await po.save();
    return res.json({ success: true, message: `PO ${po.poCode} approved — ready to send to vendor`, purchaseOrder: po });
  } catch (err) {
    return sendError(res, err, 'approve purchase order');
  }
};

exports.markSent = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const po = await findPo(ctx, req.params.id);
    if (!RECEIVABLE.includes(po.status)) return res.status(409).json({ success: false, message: 'Approve the PO before sending it' });
    po.sentAt = new Date();
    await po.save();
    return res.json({ success: true, message: `PO ${po.poCode} marked as sent to vendor`, purchaseOrder: po });
  } catch (err) {
    return sendError(res, err, 'mark purchase order sent');
  }
};

exports.cancelPo = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const po = await findPo(ctx, req.params.id);
    if (['cancelled', 'closed', 'received'].includes(po.status)) {
      return res.status(409).json({ success: false, message: `PO is already ${po.status}` });
    }
    const posted = await GoodsReceipt.countDocuments({ purchaseOrder: po._id, status: 'posted' });
    if (posted) return res.status(409).json({ success: false, message: 'Goods were received on this PO — short-close it instead of cancelling' });
    po.status = 'cancelled';
    po.cancelledAt = new Date();
    po.cancelReason = String(req.body?.reason || '').trim();
    po.updatedBy = actor(req);
    await po.save();
    return res.json({ success: true, message: `PO ${po.poCode} cancelled`, purchaseOrder: po });
  } catch (err) {
    return sendError(res, err, 'cancel purchase order');
  }
};

// Short-close: stop waiting for the remaining quantity
exports.closePo = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const po = await findPo(ctx, req.params.id);
    if (!RECEIVABLE.includes(po.status)) return res.status(409).json({ success: false, message: 'Only an open PO can be short-closed' });
    po.items.forEach((i) => {
      i.shortClosedQty = (i.shortClosedQty || 0) + pendingQty(i);
    });
    po.status = 'closed';
    po.closedAt = new Date();
    po.closeReason = String(req.body?.reason || '').trim();
    po.updatedBy = actor(req);
    await po.save();
    return res.json({ success: true, message: `PO ${po.poCode} short-closed`, purchaseOrder: po });
  } catch (err) {
    return sendError(res, err, 'close purchase order');
  }
};

// Final closure: everything received, billed, matched and paid
exports.completePo = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const po = await findPo(ctx, req.params.id);
    if (po.status !== 'received') return res.status(409).json({ success: false, message: 'Only a fully received PO can be closed — short-close it if goods are still pending' });
    const grns = await GoodsReceipt.find({ purchaseOrder: po._id, status: 'posted' }).select('grnCode balance matching').lean();
    const unpaid = grns.filter((g) => g.balance > 0.009);
    if (unpaid.length) return res.status(409).json({ success: false, message: `Pay the pending bill(s) first: ${unpaid.map((g) => g.grnCode).join(', ')}` });
    const held = grns.filter((g) => g.matching?.status === 'mismatch');
    if (held.length) return res.status(409).json({ success: false, message: `Resolve the matching difference on ${held.map((g) => g.grnCode).join(', ')} first` });
    po.status = 'completed';
    po.closedAt = new Date();
    po.closeReason = String(req.body?.reason || 'Received, billed and paid').trim();
    po.updatedBy = actor(req);
    await po.save();
    return res.json({ success: true, message: `PO ${po.poCode} closed — process complete`, purchaseOrder: po });
  } catch (err) {
    return sendError(res, err, 'complete purchase order');
  }
};

exports.deletePo = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const po = await findPo(ctx, req.params.id);
    if (po.status !== 'draft') return res.status(409).json({ success: false, message: 'Only a draft PO can be deleted — cancel it instead' });
    await po.deleteOne();
    return res.json({ success: true, message: `Draft ${po.poCode} deleted` });
  } catch (err) {
    return sendError(res, err, 'delete purchase order');
  }
};

exports.duplicatePo = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const src = await findPo(ctx, req.params.id);
    const vendor = await loadVendor(ctx, src.vendor);
    const items = src.items.map((i) => ({
      product: i.product,
      itemCode: i.itemCode,
      name: i.name,
      hsnCode: i.hsnCode,
      uom: i.uom,
      specification: i.specification,
      quantity: i.quantity,
      rate: i.rate,
      discountPercent: i.discountPercent,
      discountAmount: i.discountPercent ? 0 : i.discountAmount,
      gstPercent: i.gstPercent,
    }));
    const deliverTo = await resolveDeliverTo(ctx, { deliverTo: src.deliverTo });
    const content = await buildPoContent(ctx, { items, otherCharges: src.otherCharges, interState: src.interState }, vendor, deliverTo);
    const po = await PurchaseOrder.create({
      ...ownerScope(ctx),
      poCode: await nextCode(ctx, 'po', 'PO'),
      poType: src.poType,
      poDate: new Date(),
      category: src.category,
      vendor: vendor._id,
      vendorSnapshot: vendorSnapshot(vendor),
      deliverTo,
      paymentTerms: src.paymentTerms,
      ...content,
      status: 'draft',
      terms: src.terms,
      notes: src.notes,
      createdBy: actor(req),
      updatedBy: actor(req),
    });
    return res.status(201).json({ success: true, message: `Copied to new draft ${po.poCode}`, purchaseOrder: po });
  } catch (err) {
    return sendError(res, err, 'duplicate purchase order');
  }
};

exports.RECEIVABLE = RECEIVABLE;
exports.vendorSnapshot = vendorSnapshot;
exports.loadVendor = loadVendor;
exports.cleanDocs = cleanDocs;
exports.buildPoContent = buildPoContent;
exports.resolveDeliverTo = resolveDeliverTo;
exports.mongoose = mongoose;
