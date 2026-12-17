const { PurchaseRequest, Rfq } = require('../../../models/procurement/sourcing');
const PurchaseOrder = require('../../../models/procurement/purchaseOrder');
const Vendor = require('../../../models/procurement/vendor');
const Product = require('../../../models/product');
const {
  ownerCtx, ownerScope, actor, isId, escapeRegex, parsePaging, paging, parseDay, dateRange, nextCode, sendError, httpError,
} = require('./context');
const { computeLine, r2, num } = require('../../../utils/procurementCalc');
const po = require('./poController');

// Seller = own shop owner (always allowed). Admin needs an admin/purchase-type role.
function canApprove(req, ctx) {
  if (ctx.ownerType === 'seller') return true;
  const role = req.admin?.role;
  const perms = role?.permissions || [];
  return role?.name === 'super_admin' || perms.includes('*') || perms.some((p) => /(purchase|procure|inventory|erp)/i.test(p));
}
const deny = (res) => res.status(403).json({ success: false, message: 'Your role cannot approve purchase requests or vendor selections' });

const cleanDocs = po.cleanDocs;

async function pickItems(ctx, rawItems, extra = () => ({})) {
  const raw = Array.isArray(rawItems) ? rawItems : [];
  if (!raw.length) throw httpError(400, 'Add at least one item');
  const ids = raw.map((i) => i.product).filter(isId);
  const products = await Product.find({ _id: { $in: ids }, ...(ctx.productScope || {}) }).select('name itemCode hsnCode unit gstPercent').lean();
  const map = new Map(products.map((p) => [String(p._id), p]));
  return raw.map((r, idx) => {
    const p = isId(r.product) ? map.get(String(r.product)) : null;
    if (!p) throw httpError(400, `Line ${idx + 1}: pick the item from Item Master`);
    if (!(num(r.quantity) > 0)) throw httpError(400, `Line ${idx + 1} (${p.name}): quantity must be more than 0`);
    return {
      ...(r._id && isId(r._id) ? { _id: r._id } : {}),
      product: p._id,
      itemCode: p.itemCode || '',
      name: p.name,
      hsnCode: p.hsnCode || '',
      uom: p.unit || '',
      gstPercent: p.gstPercent || 0,
      quantity: num(r.quantity),
      specification: String(r.specification || '').trim(),
      ...extra(r),
    };
  });
}

// ─── Purchase Request / Indent ───────────────────────────────────────────────
async function findPr(ctx, id) {
  if (!isId(id)) throw httpError(400, 'Invalid request ID');
  const doc = await PurchaseRequest.findOne({ _id: id, ...ownerScope(ctx) });
  if (!doc) throw httpError(404, 'Purchase request not found');
  return doc;
}

exports.listPrs = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query);
    const filter = { ...ownerScope(ctx), ...dateRange(req.query, 'prDate') };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.priority) filter.priority = req.query.priority;
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      filter.$or = [{ prCode: rx }, { department: rx }, { purpose: rx }, { 'items.name': rx }, { 'requestedBy.name': rx }];
    }
    const [rows, total] = await Promise.all([
      PurchaseRequest.find(filter).sort({ prDate: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      PurchaseRequest.countDocuments(filter),
    ]);
    return res.json({ success: true, requests: rows.map((r) => ({ ...r, itemCount: r.items.length })), pagination: paging(page, limit, total) });
  } catch (err) {
    return sendError(res, err, 'load purchase requests');
  }
};

exports.createPr = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const b = req.body || {};
    const items = await pickItems(ctx, b.items, (r) => ({ estimatedRate: Math.max(0, num(r.estimatedRate)) }));
    const doc = await PurchaseRequest.create({
      ...ownerScope(ctx),
      prCode: await nextCode(ctx, 'indent', 'IND'),
      prDate: parseDay(b.prDate) || new Date(),
      requiredBy: parseDay(b.requiredBy, true),
      priority: ['low', 'normal', 'urgent'].includes(b.priority) ? b.priority : 'normal',
      department: String(b.department || '').trim(),
      purpose: String(b.purpose || '').trim(),
      notes: String(b.notes || ''),
      items,
      requestedBy: actor(req),
    });
    return res.status(201).json({ success: true, message: `Purchase request ${doc.prCode} saved as draft`, purchaseRequest: doc });
  } catch (err) {
    return sendError(res, err, 'create purchase request');
  }
};

exports.getPr = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const doc = await findPr(ctx, req.params.id);
    await doc.populate([{ path: 'items.product', select: 'quantity images lowStockThreshold' }]);
    return res.json({ success: true, purchaseRequest: doc });
  } catch (err) {
    return sendError(res, err, 'load purchase request');
  }
};

exports.updatePr = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const doc = await findPr(ctx, req.params.id);
    if (!['draft', 'rejected'].includes(doc.status)) return res.status(409).json({ success: false, message: 'Only a draft or rejected request can be edited' });
    const b = req.body || {};
    if (b.items) doc.items = await pickItems(ctx, b.items, (r) => ({ estimatedRate: Math.max(0, num(r.estimatedRate)) }));
    if (b.prDate) doc.prDate = parseDay(b.prDate) || doc.prDate;
    if (b.requiredBy !== undefined) doc.requiredBy = parseDay(b.requiredBy, true);
    if (b.priority && ['low', 'normal', 'urgent'].includes(b.priority)) doc.priority = b.priority;
    if (b.department !== undefined) doc.department = String(b.department).trim();
    if (b.purpose !== undefined) doc.purpose = String(b.purpose).trim();
    if (b.notes !== undefined) doc.notes = String(b.notes);
    if (doc.status === 'rejected') { doc.status = 'draft'; doc.rejectReason = ''; }
    await doc.save();
    return res.json({ success: true, message: `${doc.prCode} updated`, purchaseRequest: doc });
  } catch (err) {
    return sendError(res, err, 'update purchase request');
  }
};

const prAction = (name, run) => async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const doc = await findPr(ctx, req.params.id);
    const out = await run(doc, req, ctx, res);
    if (typeof out !== 'string') return undefined; // handler already responded (e.g. 403)
    await doc.save();
    return res.json({ success: true, message: out, purchaseRequest: doc });
  } catch (err) {
    return sendError(res, err, name);
  }
};

exports.submitPr = prAction('submit purchase request', (doc) => {
  if (!['draft'].includes(doc.status)) throw httpError(409, 'Only a draft can be sent for approval');
  doc.status = 'pending_approval';
  return `${doc.prCode} sent for approval`;
});
exports.approvePr = prAction('approve purchase request', (doc, req, ctx, res) => {
  if (!canApprove(req, ctx)) return deny(res);
  if (!['draft', 'pending_approval'].includes(doc.status)) throw httpError(409, `Request is already ${doc.status.replace('_', ' ')}`);
  doc.status = 'approved';
  doc.approvedBy = actor(req);
  doc.approvedAt = new Date();
  doc.rejectReason = '';
  return `${doc.prCode} approved — now send an RFQ to vendors`;
});
exports.rejectPr = prAction('reject purchase request', (doc, req, ctx, res) => {
  if (!canApprove(req, ctx)) return deny(res);
  if (doc.status !== 'pending_approval') throw httpError(409, 'Only a request waiting for approval can be rejected');
  const reason = String(req.body?.reason || '').trim();
  if (!reason) throw httpError(400, 'Enter the reason for rejecting');
  doc.status = 'rejected';
  doc.rejectReason = reason;
  return `${doc.prCode} rejected`;
});
exports.cancelPr = prAction('cancel purchase request', (doc) => {
  if (['rfq_issued', 'ordered', 'cancelled'].includes(doc.status)) throw httpError(409, `A request that is ${doc.status.replace('_', ' ')} can't be cancelled here`);
  doc.status = 'cancelled';
  return `${doc.prCode} cancelled`;
});
exports.deletePr = async (req, res) => {
  try {
    const doc = await findPr(ownerCtx(req), req.params.id);
    if (doc.status !== 'draft') return res.status(409).json({ success: false, message: 'Only a draft can be deleted — cancel it instead' });
    await doc.deleteOne();
    return res.json({ success: true, message: `Draft ${doc.prCode} deleted` });
  } catch (err) {
    return sendError(res, err, 'delete purchase request');
  }
};

// ─── RFQ & quotations ────────────────────────────────────────────────────────
async function findRfq(ctx, id) {
  if (!isId(id)) throw httpError(400, 'Invalid RFQ ID');
  const doc = await Rfq.findOne({ _id: id, ...ownerScope(ctx) });
  if (!doc) throw httpError(404, 'RFQ not found');
  return doc;
}

async function vendorEntries(ctx, ids, existing = []) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).filter(isId).map(String))];
  const have = new Map(existing.map((v) => [String(v.vendor), v]));
  const out = [];
  for (const id of list) {
    if (have.has(id)) { out.push(have.get(id)); continue; }
    const v = await Vendor.findOne({ _id: id, ...ownerScope(ctx) }).select('vendorCode name status').lean();
    if (!v) throw httpError(404, 'A selected vendor was not found');
    if (v.status === 'blocked' || v.status === 'inactive') throw httpError(400, `Vendor ${v.name} is ${v.status}`);
    out.push({ vendor: v._id, vendorCode: v.vendorCode, vendorName: v.name, status: 'invited' });
  }
  for (const [id, v] of have) {
    if (!list.includes(id) && v.status !== 'invited') out.push(v); // quoted vendors can't be dropped
  }
  return out;
}

exports.listRfqs = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query);
    const filter = { ...ownerScope(ctx), ...dateRange(req.query, 'rfqDate') };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      filter.$or = [{ rfqCode: rx }, { prCode: rx }, { poCode: rx }, { 'items.name': rx }, { 'vendors.vendorName': rx }];
    }
    const [rows, total] = await Promise.all([
      Rfq.find(filter).select('-vendors.quotation.lines -vendors.quotation.documents').sort({ rfqDate: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      Rfq.countDocuments(filter),
    ]);
    return res.json({
      success: true,
      rfqs: rows.map((r) => ({
        ...r,
        itemCount: r.items.length,
        vendorCount: r.vendors.length,
        quotedCount: r.vendors.filter((v) => v.status === 'quoted').length,
      })),
      pagination: paging(page, limit, total),
    });
  } catch (err) {
    return sendError(res, err, 'load RFQs');
  }
};

exports.createRfq = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const b = req.body || {};
    let pr = null;
    let items;
    if (b.purchaseRequest) {
      pr = await findPr(ctx, b.purchaseRequest);
      if (pr.status !== 'approved') throw httpError(409, `Request ${pr.prCode} must be approved before asking vendors for quotes (it is ${pr.status.replace('_', ' ')})`);
      items = pr.items.map((i) => ({
        product: i.product, itemCode: i.itemCode, name: i.name, hsnCode: i.hsnCode, uom: i.uom,
        gstPercent: i.gstPercent, quantity: i.quantity, specification: i.specification,
      }));
    } else {
      items = await pickItems(ctx, b.items);
    }
    const vendors = await vendorEntries(ctx, b.vendors);
    if (!vendors.length) throw httpError(400, 'Choose at least one vendor to ask for a quotation');
    const doc = await Rfq.create({
      ...ownerScope(ctx),
      rfqCode: await nextCode(ctx, 'rfq', 'RFQ'),
      rfqDate: new Date(),
      closingDate: parseDay(b.closingDate, true),
      purchaseRequest: pr?._id || null,
      prCode: pr?.prCode || '',
      items,
      vendors,
      terms: String(b.terms || ''),
      notes: String(b.notes || ''),
      status: 'draft',
      createdBy: actor(req),
    });
    if (pr) {
      pr.status = 'rfq_issued';
      pr.rfq = doc._id;
      pr.rfqCode = doc.rfqCode;
      await pr.save();
    }
    return res.status(201).json({ success: true, message: `${doc.rfqCode} created — send it to the vendors`, rfq: doc });
  } catch (err) {
    return sendError(res, err, 'create RFQ');
  }
};

function comparisonOf(rfq) {
  const quoted = rfq.vendors.filter((v) => v.status === 'quoted');
  const items = rfq.items.map((it) => {
    const offers = rfq.vendors.map((v) => {
      const line = v.quotation?.lines?.find((l) => String(l.item) === String(it._id));
      if (v.status !== 'quoted' || !line || !line.available || !(line.rate > 0)) return { vendor: v.vendor, available: false };
      return { vendor: v.vendor, available: true, rate: line.rate, discountPercent: line.discountPercent, gstPercent: line.gstPercent, amount: line.amount, gross: line.gross, unit: it.quantity ? r2(line.gross / it.quantity) : 0 };
    });
    const avail = offers.filter((o) => o.available);
    const best = avail.length ? avail.reduce((a, b) => (b.gross < a.gross ? b : a)) : null;
    return { item: it._id, name: it.name, quantity: it.quantity, uom: it.uom, offers, lowestVendor: best?.vendor || null };
  });
  const full = quoted.filter((v) => v.quotation.complete);
  const lowest = full.length ? Math.min(...full.map((v) => v.quotation.total)) : 0;
  const vendors = rfq.vendors.map((v) => ({
    vendor: v.vendor,
    vendorCode: v.vendorCode,
    vendorName: v.vendorName,
    status: v.status,
    total: v.quotation?.total || 0,
    complete: !!v.quotation?.complete,
    deliveryDays: v.quotation?.deliveryDays || 0,
    paymentTerms: v.quotation?.paymentTerms || '',
    validTill: v.quotation?.validTill || null,
    isLowest: v.status === 'quoted' && v.quotation.complete && Math.abs(v.quotation.total - lowest) < 0.01,
    rank: v.status === 'quoted' && v.quotation.complete ? 1 + full.filter((x) => x.quotation.total < v.quotation.total - 0.01).length : null,
  }));
  return { items, vendors, lowestTotal: lowest };
}

exports.getRfq = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const doc = await findRfq(ctx, req.params.id);
    return res.json({ success: true, rfq: doc, comparison: comparisonOf(doc) });
  } catch (err) {
    return sendError(res, err, 'load RFQ');
  }
};

exports.updateRfq = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const doc = await findRfq(ctx, req.params.id);
    if (!['draft', 'sent'].includes(doc.status)) return res.status(409).json({ success: false, message: `An RFQ that is ${doc.status.replace('_', ' ')} can't be edited` });
    const b = req.body || {};
    if (b.vendors) doc.vendors = await vendorEntries(ctx, b.vendors, doc.vendors);
    if (b.closingDate !== undefined) doc.closingDate = parseDay(b.closingDate, true);
    if (b.terms !== undefined) doc.terms = String(b.terms);
    if (b.notes !== undefined) doc.notes = String(b.notes);
    await doc.save();
    return res.json({ success: true, message: `${doc.rfqCode} updated`, rfq: doc, comparison: comparisonOf(doc) });
  } catch (err) {
    return sendError(res, err, 'update RFQ');
  }
};

exports.sendRfq = async (req, res) => {
  try {
    const doc = await findRfq(ownerCtx(req), req.params.id);
    if (doc.status !== 'draft') return res.status(409).json({ success: false, message: 'This RFQ is already sent' });
    if (!doc.vendors.length) return res.status(400).json({ success: false, message: 'Add at least one vendor' });
    doc.status = 'sent';
    doc.sentAt = new Date();
    await doc.save();
    return res.json({ success: true, message: `${doc.rfqCode} sent to ${doc.vendors.length} vendor(s) — enter their quotations as they arrive`, rfq: doc, comparison: comparisonOf(doc) });
  } catch (err) {
    return sendError(res, err, 'send RFQ');
  }
};

exports.saveQuotation = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const doc = await findRfq(ctx, req.params.id);
    if (!['sent', 'selection_pending'].includes(doc.status)) return res.status(409).json({ success: false, message: doc.status === 'draft' ? 'Send the RFQ first' : `RFQ is ${doc.status.replace('_', ' ')}` });
    const v = doc.vendors.id(req.params.vendorId);
    if (!v) return res.status(404).json({ success: false, message: 'Vendor is not on this RFQ' });
    const b = req.body || {};
    const byItem = new Map(doc.items.map((i) => [String(i._id), i]));
    const lines = [];
    for (const raw of Array.isArray(b.lines) ? b.lines : []) {
      const it = byItem.get(String(raw.item));
      if (!it) throw httpError(400, 'A quotation line does not match an RFQ item');
      const available = raw.available !== false && raw.available !== 'false';
      if (!available || !(num(raw.rate) > 0)) {
        lines.push({ item: it._id, available: false, rate: 0, remark: String(raw.remark || '').trim() });
        continue;
      }
      const c = computeLine({ quantity: it.quantity, rate: raw.rate, discountPercent: raw.discountPercent, gstPercent: raw.gstPercent ?? it.gstPercent });
      lines.push({ item: it._id, available: true, rate: c.rate, discountPercent: c.discountPercent, gstPercent: c.gstPercent, amount: c.afterDiscountAmount, taxAmount: c.taxAmount, gross: c.grossAmount, remark: String(raw.remark || '').trim() });
    }
    const priced = lines.filter((l) => l.available);
    if (!priced.length) throw httpError(400, 'Enter a rate for at least one item (or mark the vendor as declined)');
    const freight = Math.max(0, r2(num(b.freight)));
    v.status = 'quoted';
    v.quotation = {
      reference: String(b.reference || '').trim(),
      date: parseDay(b.date) || new Date(),
      validTill: parseDay(b.validTill, true),
      deliveryDays: Math.max(0, parseInt(b.deliveryDays, 10) || 0),
      paymentTerms: String(b.paymentTerms || '').trim(),
      freight,
      notes: String(b.notes || ''),
      lines,
      total: r2(priced.reduce((s, l) => s + l.gross, 0) + freight),
      complete: doc.items.every((i) => priced.some((l) => String(l.item) === String(i._id))),
      documents: cleanDocs(b.documents),
      receivedAt: new Date(),
    };
    // a changed quote invalidates a pending selection
    if (doc.status === 'selection_pending') {
      doc.status = 'sent';
      doc.selection = { status: '' };
    }
    await doc.save();
    return res.json({ success: true, message: `Quotation from ${v.vendorName} saved${v.quotation.complete ? '' : ' (partial — some items not quoted)'}`, rfq: doc, comparison: comparisonOf(doc) });
  } catch (err) {
    return sendError(res, err, 'save quotation');
  }
};

exports.declineQuotation = async (req, res) => {
  try {
    const doc = await findRfq(ownerCtx(req), req.params.id);
    if (!['sent', 'selection_pending'].includes(doc.status)) return res.status(409).json({ success: false, message: 'RFQ is not open for quotations' });
    const v = doc.vendors.id(req.params.vendorId);
    if (!v) return res.status(404).json({ success: false, message: 'Vendor is not on this RFQ' });
    if (doc.selection?.vendor && String(doc.selection.vendor) === String(v.vendor) && doc.selection.status) {
      return res.status(409).json({ success: false, message: 'This vendor is the current selection — withdraw the selection first' });
    }
    v.status = 'declined';
    v.quotation = { lines: [], total: 0, complete: false, documents: [], notes: String(req.body?.reason || '').trim() };
    await doc.save();
    return res.json({ success: true, message: `${v.vendorName} marked as declined`, rfq: doc, comparison: comparisonOf(doc) });
  } catch (err) {
    return sendError(res, err, 'decline quotation');
  }
};

exports.selectVendor = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const doc = await findRfq(ctx, req.params.id);
    if (!['sent', 'selection_pending'].includes(doc.status)) return res.status(409).json({ success: false, message: `RFQ is ${doc.status.replace('_', ' ')}` });
    const v = doc.vendors.find((x) => String(x.vendor) === String(req.body?.vendor));
    if (!v || v.status !== 'quoted') throw httpError(400, 'Pick a vendor who has sent a quotation');
    if (!v.quotation.complete) throw httpError(400, `${v.vendorName} has not quoted every item — ask for a complete quotation`);
    const cmp = comparisonOf(doc);
    const reason = String(req.body?.reason || '').trim();
    if (v.quotation.total > cmp.lowestTotal + 0.01 && !reason) throw httpError(400, 'This is not the lowest quotation — enter the reason for choosing this vendor');
    doc.selection = {
      vendor: v.vendor, vendorName: v.vendorName, total: v.quotation.total, lowestTotal: cmp.lowestTotal, reason,
      selectedBy: actor(req), selectedAt: new Date(), status: 'pending',
    };
    doc.status = 'selection_pending';
    await doc.save();
    return res.json({ success: true, message: `${v.vendorName} proposed — waiting for approval`, rfq: doc, comparison: cmp });
  } catch (err) {
    return sendError(res, err, 'select vendor');
  }
};

exports.approveSelection = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!canApprove(req, ctx)) return deny(res);
    const doc = await findRfq(ctx, req.params.id);
    if (doc.status !== 'selection_pending') return res.status(409).json({ success: false, message: 'No vendor selection is waiting for approval' });
    doc.selection.status = 'approved';
    doc.selection.approvedBy = actor(req);
    doc.selection.approvedAt = new Date();
    doc.status = 'selected';
    await doc.save();
    return res.json({ success: true, message: `${doc.selection.vendorName} approved — create the purchase order`, rfq: doc, comparison: comparisonOf(doc) });
  } catch (err) {
    return sendError(res, err, 'approve vendor selection');
  }
};

exports.rejectSelection = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!canApprove(req, ctx)) return deny(res);
    const doc = await findRfq(ctx, req.params.id);
    if (!['selection_pending', 'selected'].includes(doc.status)) return res.status(409).json({ success: false, message: 'Nothing to reject' });
    const reason = String(req.body?.reason || '').trim();
    if (!reason) throw httpError(400, 'Enter the reason');
    doc.selection = { status: 'rejected', rejectReason: reason, vendorName: doc.selection.vendorName };
    doc.status = 'sent';
    await doc.save();
    return res.json({ success: true, message: 'Selection rejected — choose another vendor', rfq: doc, comparison: comparisonOf(doc) });
  } catch (err) {
    return sendError(res, err, 'reject vendor selection');
  }
};

// Approved vendor → draft Purchase Order with the quoted rates
exports.createPoFromRfq = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const doc = await findRfq(ctx, req.params.id);
    if (doc.status === 'ordered') {
      const existing = doc.purchaseOrder ? await PurchaseOrder.findById(doc.purchaseOrder).select('status poCode') : null;
      if (existing && existing.status !== 'cancelled') return res.status(409).json({ success: false, message: `PO ${existing.poCode} is already created from this RFQ` });
    } else if (doc.status !== 'selected') {
      return res.status(409).json({ success: false, message: 'The vendor selection must be approved first' });
    }
    const v = doc.vendors.find((x) => String(x.vendor) === String(doc.selection.vendor));
    if (!v) throw httpError(400, 'Selected vendor not found on this RFQ');
    const vendor = await po.loadVendor(ctx, v.vendor);
    const body = req.body || {};
    const deliverTo = await po.resolveDeliverTo(ctx, body);
    const items = doc.items.map((it) => {
      const q = v.quotation.lines.find((l) => String(l.item) === String(it._id) && l.available);
      return { product: it.product, itemCode: it.itemCode, name: it.name, hsnCode: it.hsnCode, uom: it.uom, specification: it.specification, quantity: it.quantity, rate: q?.rate || 0, discountPercent: q?.discountPercent || 0, gstPercent: q?.gstPercent ?? it.gstPercent };
    });
    const freight = v.quotation.freight > 0 ? [{ name: 'Freight', amount: v.quotation.freight, gstPercent: 0 }] : [];
    const content = await po.buildPoContent(ctx, { items, otherCharges: freight }, vendor, deliverTo);
    const delivery = v.quotation.deliveryDays > 0 ? new Date(Date.now() + v.quotation.deliveryDays * 86400000) : null;
    const order = await PurchaseOrder.create({
      ...ownerScope(ctx),
      poCode: await nextCode(ctx, 'po', 'PO'),
      poType: 'goods',
      poDate: new Date(),
      expectedDelivery: delivery,
      purchaseRequest: doc.purchaseRequest || null,
      prCode: doc.prCode,
      rfq: doc._id,
      rfqCode: doc.rfqCode,
      vendor: vendor._id,
      vendorSnapshot: po.vendorSnapshot(vendor),
      deliverTo,
      paymentTerms: v.quotation.paymentTerms || (vendor.creditDays ? `${vendor.creditDays} days credit` : ''),
      ...content,
      status: 'draft',
      terms: doc.terms,
      notes: `From ${doc.rfqCode}${v.quotation.reference ? ` · quotation ${v.quotation.reference}` : ''}`,
      documents: v.quotation.documents.map((d) => ({ name: d.name, url: d.url, fileName: d.fileName })),
      createdBy: actor(req),
      updatedBy: actor(req),
    });
    doc.status = 'ordered';
    doc.purchaseOrder = order._id;
    doc.poCode = order.poCode;
    await doc.save();
    if (doc.purchaseRequest) {
      await PurchaseRequest.updateOne({ _id: doc.purchaseRequest }, { $set: { status: 'ordered', purchaseOrder: order._id, poCode: order.poCode } });
    }
    return res.status(201).json({ success: true, message: `PO ${order.poCode} created as draft from ${v.vendorName}'s quotation`, purchaseOrder: order });
  } catch (err) {
    return sendError(res, err, 'create purchase order from RFQ');
  }
};

exports.cancelRfq = async (req, res) => {
  try {
    const doc = await findRfq(ownerCtx(req), req.params.id);
    if (['ordered', 'cancelled'].includes(doc.status)) return res.status(409).json({ success: false, message: `RFQ is already ${doc.status}` });
    doc.status = 'cancelled';
    await doc.save();
    if (doc.purchaseRequest) {
      await PurchaseRequest.updateOne({ _id: doc.purchaseRequest, status: 'rfq_issued' }, { $set: { status: 'approved', rfq: null, rfqCode: '' } });
    }
    return res.json({ success: true, message: `${doc.rfqCode} cancelled`, rfq: doc });
  } catch (err) {
    return sendError(res, err, 'cancel RFQ');
  }
};

exports.canApprove = canApprove;
