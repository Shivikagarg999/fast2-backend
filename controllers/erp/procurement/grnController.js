const PurchaseOrder = require('../../../models/procurement/purchaseOrder');
const GoodsReceipt = require('../../../models/procurement/goodsReceipt');
const VendorPayment = require('../../../models/procurement/vendorPayment');
const Product = require('../../../models/product');
const { adjustStockWithLog } = require('../../../utils/erpHooks');
const { logErpAudit } = require('../../../utils/erpAudit');
const {
  ownerCtx, ownerScope, actor, isId, escapeRegex, parsePaging, paging, parseDay, dateRange, nextCode, sendError, httpError,
} = require('./context');
const { computeLine, computeCharges, computeTotals, isInterState, r2, num } = require('../../../utils/procurementCalc');
const { findPo, pendingQty, RECEIVABLE, loadVendor, cleanDocs, resolveDeliverTo } = require('./poController');

const payStatus = (net, paid) => (paid <= 0.009 ? 'unpaid' : paid + 0.009 >= net ? 'paid' : 'partial');

// Spread other charges (freight etc.) over lines by value → landed unit cost
function landedCosts(lines, charges) {
  const extra = charges.reduce((s, c) => s + c.amount, 0);
  const base = lines.reduce((s, l) => s + l.afterDiscountAmount, 0);
  return lines.map((l) => {
    const share = base > 0 ? (l.afterDiscountAmount / base) * extra : 0;
    return l.acceptedQty > 0 ? r2((l.afterDiscountAmount + share) / l.acceptedQty) : 0;
  });
}

// 3-way match: PO (what was ordered, at what rate) vs GRN (what was accepted) vs vendor invoice (what they bill)
function threeWayMatch(po, lines, totals, invoiceAmount) {
  if (!po) return { status: 'na', issues: [], checkedAt: new Date() };
  const issues = [];
  const byId = new Map(po.items.map((i) => [String(i._id), i]));
  for (const l of lines) {
    const pi = byId.get(String(l.poItem));
    if (!pi) continue;
    if (Math.abs((l.rate || 0) - (pi.rate || 0)) > 0.005) issues.push(`${l.name}: billed rate ₹${l.rate} but PO rate is ₹${pi.rate}`);
    if (Math.abs((l.gstPercent || 0) - (pi.gstPercent || 0)) > 0.005) issues.push(`${l.name}: GST ${l.gstPercent}% but PO says ${pi.gstPercent}%`);
  }
  if (invoiceAmount !== null && Math.abs(invoiceAmount - totals.netAmount) > 1) {
    issues.push(`Vendor invoice ₹${invoiceAmount} differs from received goods value ₹${totals.netAmount} (difference ₹${r2(invoiceAmount - totals.netAmount)})`);
  }
  return { status: issues.length ? 'mismatch' : 'matched', issues, checkedAt: new Date() };
}

// Use the vendor's unused advance payments against open bills (oldest due first)
async function allocateAdvances(ctx, vendorId) {
  const advances = await VendorPayment.find({ ...ownerScope(ctx), vendor: vendorId, status: 'posted', unallocatedAmount: { $gt: 0.009 } }).sort({ date: 1 });
  if (!advances.length) return 0;
  let applied = 0;
  for (const pay of advances) {
    let left = pay.unallocatedAmount;
    const bills = await GoodsReceipt.find({ ...ownerScope(ctx), vendor: vendorId, status: 'posted', balance: { $gt: 0.009 }, 'matching.status': { $ne: 'mismatch' } }).sort({ dueDate: 1, receivedDate: 1 });
    for (const bill of bills) {
      if (left <= 0.009) break;
      const amt = r2(Math.min(left, bill.balance));
      const updated = await GoodsReceipt.findOneAndUpdate(
        { _id: bill._id, balance: { $gte: amt - 0.009 } },
        {
          $inc: { amountPaid: amt, balance: -amt },
          $push: { payments: { payment: pay._id, paymentCode: pay.paymentCode, amount: amt, date: pay.date } },
        },
        { new: true }
      );
      if (!updated) continue;
      updated.paymentStatus = payStatus(updated.netAmount - (updated.returnedAmount || 0), updated.amountPaid);
      if (updated.balance < 0.01) updated.balance = 0;
      await updated.save();
      pay.allocations.push({ grn: bill._id, grnCode: bill.grnCode, amount: amt });
      left = r2(left - amt);
      applied = r2(applied + amt);
    }
    pay.unallocatedAmount = r2(left);
    await pay.save();
  }
  return applied;
}
exports.allocateAdvances = allocateAdvances;

// Stock in + weighted average cost
async function receiveIntoStock(lines, grnCode, vendorName, req) {
  for (const l of lines) {
    if (!l.product || !(l.acceptedQty > 0)) continue;
    const product = await Product.findById(l.product).select('quantity avgCost purchasePrice').lean();
    if (!product) continue;
    const prevQty = Math.max(0, product.quantity || 0);
    const prevAvg = product.avgCost || product.purchasePrice || 0;
    const avgCost = prevAvg > 0 && prevQty > 0 ? r2((prevQty * prevAvg + l.acceptedQty * l.unitCost) / (prevQty + l.acceptedQty)) : l.unitCost;
    await adjustStockWithLog({
      productId: l.product,
      delta: l.acceptedQty,
      changeType: 'grn_received',
      changeReason: `GRN ${grnCode} from ${vendorName}`,
      changedBy: actor(req),
    });
    await Product.updateOne({ _id: l.product }, { $set: { avgCost, purchasePrice: l.unitCost } });
  }
}

exports.createGrn = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const body = req.body || {};
    const receivedDate = parseDay(body.receivedDate) || new Date();
    const invoiceDate = parseDay(body.vendorInvoiceDate);
    const rawItems = Array.isArray(body.items) ? body.items : [];
    let po = null;
    let vendor;
    let lines = [];
    let interState;

    if (body.purchaseOrder) {
      po = await findPo(ctx, body.purchaseOrder);
      if (!RECEIVABLE.includes(po.status)) {
        return res.status(409).json({ success: false, message: `PO ${po.poCode} is ${po.status.replace('_', ' ')} — it must be approved to receive goods` });
      }
      vendor = await loadVendor(ctx, po.vendor);
      interState = po.interState;
      const byId = new Map(po.items.map((i) => [String(i._id), i]));
      for (const raw of rawItems) {
        const poItem = byId.get(String(raw.poItem));
        if (!poItem) throw httpError(400, 'An item does not belong to this PO');
        const received = num(raw.receivedQty);
        const rejected = Math.min(received, Math.max(0, num(raw.rejectedQty)));
        if (received <= 0) continue;
        const accepted = r2(received - rejected);
        const pending = pendingQty(poItem);
        if (accepted > pending + 0.0001) {
          throw httpError(400, `${poItem.name}: accepted ${accepted} is more than pending ${pending} ${poItem.uom || ''}`.trim());
        }
        const rate = raw.rate !== undefined && raw.rate !== '' ? num(raw.rate) : poItem.rate;
        // fixed-amount discount on the PO line is spread by quantity
        const discountAmount = poItem.discountPercent ? 0 : poItem.quantity ? (poItem.discountAmount * accepted) / poItem.quantity : 0;
        const calc = computeLine({ quantity: accepted, rate, discountPercent: poItem.discountPercent, discountAmount, gstPercent: poItem.gstPercent });
        lines.push({
          poItem: poItem._id,
          product: poItem.product,
          itemCode: poItem.itemCode,
          name: poItem.name,
          hsnCode: poItem.hsnCode,
          uom: poItem.uom,
          orderedQty: poItem.quantity,
          receivedQty: received,
          acceptedQty: accepted,
          rejectedQty: rejected,
          rejectReason: String(raw.rejectReason || '').trim(),
          batchNo: String(raw.batchNo || '').trim(),
          expiryDate: parseDay(raw.expiryDate, true),
          ...calc,
        });
      }
    } else {
      // Direct receipt without a PO (walk-in / urgent purchase)
      vendor = await loadVendor(ctx, body.vendor);
      const productIds = rawItems.map((i) => i.product).filter(isId);
      const products = await Product.find({ _id: { $in: productIds }, ...(ctx.productScope || {}) }).select('name itemCode hsnCode unit gstPercent').lean();
      const pmap = new Map(products.map((p) => [String(p._id), p]));
      rawItems.forEach((raw, idx) => {
        const product = isId(raw.product) ? pmap.get(String(raw.product)) : null;
        if (!product) throw httpError(400, `Line ${idx + 1}: pick the item from Item Master — items can't be typed in by hand`);
        const received = num(raw.receivedQty ?? raw.quantity);
        if (received <= 0) return;
        const rejected = Math.min(received, Math.max(0, num(raw.rejectedQty)));
        const accepted = r2(received - rejected);
        const name = String(raw.name || product?.name || '').trim();
        if (!name) throw httpError(400, `Line ${idx + 1}: item name is required`);
        const calc = computeLine({ ...raw, quantity: accepted, gstPercent: raw.gstPercent ?? product?.gstPercent ?? 0 });
        lines.push({
          product: product?._id || null,
          itemCode: product?.itemCode || '',
          name,
          hsnCode: String(raw.hsnCode || product?.hsnCode || ''),
          uom: String(raw.uom || product?.unit || ''),
          orderedQty: 0,
          receivedQty: received,
          acceptedQty: accepted,
          rejectedQty: rejected,
          rejectReason: String(raw.rejectReason || '').trim(),
          batchNo: String(raw.batchNo || '').trim(),
          expiryDate: parseDay(raw.expiryDate, true),
          ...calc,
        });
      });
      const deliverTo = await resolveDeliverTo(ctx, body);
      interState = body.interState !== undefined && body.interState !== '' ? !!body.interState
        : isInterState({ vendorGstin: vendor.gstin, vendorState: vendor.state, ourGstin: deliverTo.gstin, ourState: deliverTo.state });
    }

    if (!lines.length) return res.status(400).json({ success: false, message: 'Enter the received quantity for at least one item' });
    if (body.vendorInvoiceNumber) {
      const dup = await GoodsReceipt.findOne({
        ...ownerScope(ctx),
        vendor: vendor._id,
        vendorInvoiceNumber: String(body.vendorInvoiceNumber).trim(),
        status: 'posted',
      }).select('grnCode').lean();
      if (dup) return res.status(409).json({ success: false, message: `Vendor invoice ${body.vendorInvoiceNumber} is already entered in ${dup.grnCode}` });
    }

    const otherCharges = computeCharges(body.otherCharges);
    const costs = landedCosts(lines, otherCharges);
    lines = lines.map((l, i) => ({ ...l, unitCost: costs[i] }));
    const totals = computeTotals(lines, otherCharges, interState);
    const invoiceAmount = body.vendorInvoiceAmount !== undefined && body.vendorInvoiceAmount !== null && body.vendorInvoiceAmount !== '' ? r2(num(body.vendorInvoiceAmount)) : null;
    const matching = threeWayMatch(po, lines, totals, invoiceAmount);
    const recTotal = lines.reduce((t, l) => t + l.receivedQty, 0);
    const rejTotal = lines.reduce((t, l) => t + l.rejectedQty, 0);
    const qcStatus = rejTotal <= 0 ? 'passed' : rejTotal >= recTotal ? 'failed' : 'partial';
    const dueBase = invoiceDate || receivedDate;
    const dueDate = new Date(dueBase.getTime() + (vendor.creditDays || 0) * 86400000);
    const grnCode = await nextCode(ctx, 'grn', 'GRN');

    // Update the PO first; increment() makes a parallel GRN on the same PO fail instead of over-receiving
    if (po) {
      const byId = new Map(po.items.map((i) => [String(i._id), i]));
      for (const l of lines) {
        const it = byId.get(String(l.poItem));
        it.receivedQty = r2((it.receivedQty || 0) + l.acceptedQty);
        it.rejectedQty = r2((it.rejectedQty || 0) + l.rejectedQty);
      }
      po.status = po.items.every((i) => pendingQty(i) <= 0.0001) ? 'received' : 'partially_received';
      po.increment();
      try {
        await po.save();
      } catch (e) {
        if (e.name === 'VersionError') throw httpError(409, 'This PO was just updated by someone else — reload and try again');
        throw e;
      }
    }

    const grn = await GoodsReceipt.create({
      ...ownerScope(ctx),
      grnCode,
      purchaseOrder: po?._id || null,
      poCode: po?.poCode || '',
      vendor: vendor._id,
      vendorName: vendor.name,
      receivedDate,
      vendorInvoiceNumber: String(body.vendorInvoiceNumber || '').trim(),
      vendorInvoiceDate: invoiceDate,
      vendorInvoiceAmount: invoiceAmount,
      qcStatus,
      qcRemarks: String(body.qcRemarks || '').trim(),
      matching,
      dueDate,
      interState,
      items: lines,
      otherCharges,
      ...totals,
      amountPaid: 0,
      balance: totals.netAmount,
      paymentStatus: 'unpaid',
      notes: String(body.notes || ''),
      documents: cleanDocs(body.documents),
      createdBy: actor(req),
    });

    await receiveIntoStock(lines, grnCode, vendor.name, req);
    const advanceUsed = await allocateAdvances(ctx, vendor._id);

    const rejectedTotal = lines.reduce((s, l) => s + l.rejectedQty, 0);
    return res.status(201).json({
      success: true,
      message: `${grnCode} posted — stock updated${rejectedTotal ? `, ${rejectedTotal} rejected` : ''}${advanceUsed ? `, ₹${advanceUsed} advance adjusted` : ''}`,
      grn: await GoodsReceipt.findById(grn._id).lean(),
      poStatus: po?.status,
    });
  } catch (err) {
    return sendError(res, err, 'post goods receipt');
  }
};

exports.listGrns = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query);
    const filter = { ...ownerScope(ctx), ...dateRange(req.query, 'receivedDate') };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.paymentStatus) filter.paymentStatus = req.query.paymentStatus;
    if (req.query.vendor && isId(req.query.vendor)) filter.vendor = req.query.vendor;
    if (req.query.purchaseOrder && isId(req.query.purchaseOrder)) filter.purchaseOrder = req.query.purchaseOrder;
    if (req.query.overdue === '1') {
      filter.status = 'posted';
      filter.balance = { $gt: 0.009 };
      filter.dueDate = { $lt: new Date() };
    }
    if (req.query.withRejections === '1') filter['items.rejectedQty'] = { $gt: 0 };
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      filter.$or = [{ grnCode: rx }, { poCode: rx }, { vendorName: rx }, { vendorInvoiceNumber: rx }, { 'items.name': rx }];
    }
    const [grns, total, sums] = await Promise.all([
      GoodsReceipt.find(filter).select('-items -documents').sort({ receivedDate: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      GoodsReceipt.countDocuments(filter),
      GoodsReceipt.aggregate([{ $match: filter }, { $group: { _id: null, value: { $sum: '$netAmount' }, due: { $sum: '$balance' } } }]),
    ]);
    return res.json({
      success: true,
      grns,
      totalValue: r2(sums[0]?.value || 0),
      totalDue: r2(sums[0]?.due || 0),
      pagination: paging(page, limit, total),
    });
  } catch (err) {
    return sendError(res, err, 'load goods receipts');
  }
};

async function findGrn(ctx, id) {
  if (!isId(id)) throw httpError(400, 'Invalid GRN ID');
  const grn = await GoodsReceipt.findOne({ _id: id, ...ownerScope(ctx) });
  if (!grn) throw httpError(404, 'Goods receipt not found');
  return grn;
}

exports.getGrn = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const grn = await findGrn(ctx, req.params.id);
    await grn.populate([
      { path: 'vendor', select: 'vendorCode name gstin state creditDays bankAccounts contacts' },
      { path: 'purchaseOrder', select: 'poCode poDate status' },
    ]);
    return res.json({ success: true, grn });
  } catch (err) {
    return sendError(res, err, 'load goods receipt');
  }
};

exports.cancelGrn = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const grn = await findGrn(ctx, req.params.id);
    if (grn.status === 'cancelled') return res.status(409).json({ success: false, message: 'Already cancelled' });
    if ((grn.returnedAmount || 0) > 0.009) {
      return res.status(409).json({ success: false, message: `${grn.grnCode} has purchase returns — cancel those first` });
    }
    if (grn.amountPaid > 0.009) {
      return res.status(409).json({ success: false, message: `₹${grn.amountPaid} is paid against ${grn.grnCode} — cancel those payments first` });
    }
    // Stock must still be there to take back out
    for (const l of grn.items) {
      if (!l.product || !(l.acceptedQty > 0)) continue;
      const p = await Product.findById(l.product).select('name quantity').lean();
      if (p && (p.quantity || 0) < l.acceptedQty) {
        return res.status(409).json({
          success: false,
          message: `${p.name}: only ${p.quantity} in stock but ${l.acceptedQty} came in on this GRN — some is already sold. Use a purchase return instead.`,
        });
      }
    }
    if (grn.purchaseOrder) {
      const po = await PurchaseOrder.findById(grn.purchaseOrder);
      if (po) {
        const byId = new Map(po.items.map((i) => [String(i._id), i]));
        for (const l of grn.items) {
          const it = byId.get(String(l.poItem));
          if (!it) continue;
          it.receivedQty = Math.max(0, r2((it.receivedQty || 0) - l.acceptedQty));
          it.rejectedQty = Math.max(0, r2((it.rejectedQty || 0) - l.rejectedQty));
        }
        if (['received', 'partially_received'].includes(po.status)) {
          po.status = po.items.some((i) => i.receivedQty > 0) ? 'partially_received' : 'approved';
        }
        po.increment();
        await po.save();
      }
    }
    for (const l of grn.items) {
      if (!l.product || !(l.acceptedQty > 0)) continue;
      await adjustStockWithLog({
        productId: l.product,
        delta: -l.acceptedQty,
        changeType: 'grn_cancelled',
        changeReason: `GRN ${grn.grnCode} cancelled`,
        changedBy: actor(req),
      });
    }
    grn.status = 'cancelled';
    grn.cancelledAt = new Date();
    grn.cancelReason = String(req.body?.reason || '').trim();
    grn.balance = 0;
    await grn.save();
    await logErpAudit({ ctx, req, module: 'procurement', entity: 'grn', entityId: grn._id, entryNo: grn.grnCode, action: 'cancel', label: `${grn.grnCode} · ₹${grn.grandTotal}` });
    return res.json({ success: true, message: `${grn.grnCode} cancelled — stock taken back out`, grn });
  } catch (err) {
    return sendError(res, err, 'cancel goods receipt');
  }
};

exports.approveMatch = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!require('./sourcingController').canApprove(req, ctx)) return res.status(403).json({ success: false, message: 'Your role cannot approve a matching difference' });
    const grn = await findGrn(ctx, req.params.id);
    if (grn.matching?.status !== 'mismatch') return res.status(409).json({ success: false, message: 'This bill has no pending mismatch' });
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ success: false, message: 'Enter the reason for accepting the difference' });
    grn.matching.status = 'approved';
    grn.matching.overrideReason = reason;
    grn.matching.overrideBy = actor(req);
    await grn.save();
    return res.json({ success: true, message: `${grn.grnCode} mismatch approved — it can now be paid`, grn });
  } catch (err) {
    return sendError(res, err, 'approve matching difference');
  }
};

// ─── Vendor payments ──────────────────────────────────────────────────────────

exports.createPayment = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const body = req.body || {};
    const vendor = await loadVendor(ctx, body.vendor).catch(async (e) => {
      // paying an on-hold / blocked vendor is still allowed
      if (e.status === 400 && isId(body.vendor)) {
        const Vendor = require('../../../models/procurement/vendor');
        const v = await Vendor.findOne({ _id: body.vendor, ...ownerScope(ctx) }).lean();
        if (v) return v;
      }
      throw e;
    });
    const amount = r2(num(body.amount));
    if (!(amount > 0)) return res.status(400).json({ success: false, message: 'Amount must be more than 0' });
    const channel = body.channel === 'cash' || (!body.channel && body.mode === 'cash') ? 'cash' : 'bank';
    const mode = channel === 'cash' ? 'cash' : (body.mode && body.mode !== 'cash' ? body.mode : 'bank_transfer');
    if (['bank_transfer', 'upi', 'cheque'].includes(mode) && !String(body.reference || '').trim()) {
      return res.status(400).json({ success: false, message: 'Enter the UTR / cheque number' });
    }

    // Pay from a bank/cash account (required once any account is set up)
    const { BankAccount } = require('../../../models/procurement/bank');
    let bank = null;
    if (isId(body.bankAccount)) bank = await BankAccount.findOne({ _id: body.bankAccount, ...ownerScope(ctx), isActive: true });
    if (bank && channel === 'cash' && bank.type !== 'cash') return res.status(400).json({ success: false, message: 'A cash payment must be made from a cash account' });
    if (bank && channel === 'bank' && bank.type === 'cash') return res.status(400).json({ success: false, message: 'A bank payment must be made from a bank / UPI account, not cash' });
    if (!bank && (await BankAccount.exists({ ...ownerScope(ctx), isActive: true }))) {
      return res.status(400).json({ success: false, message: 'Select the bank / cash account this payment is made from' });
    }

    // Bills that fail the 3-way match can't be paid until someone approves the difference
    const chosenIds = (Array.isArray(body.allocations) ? body.allocations : []).map((a) => a.grn).filter(isId);
    if (chosenIds.length) {
      const held = await GoodsReceipt.findOne({ _id: { $in: chosenIds }, ...ownerScope(ctx), 'matching.status': 'mismatch' }).select('grnCode').lean();
      if (held) return res.status(409).json({ success: false, message: `${held.grnCode} doesn't match its PO / invoice — review and approve the mismatch before paying` });
    }

    const deductions = (Array.isArray(body.deductions) ? body.deductions : [])
      .map((d) => ({ type: ['tds', 'discount', 'other'].includes(d.type) ? d.type : 'tds', amount: r2(num(d.amount)), note: String(d.note || '').trim() }))
      .filter((d) => d.amount > 0);
    const deductionAmount = r2(deductions.reduce((t, d) => t + d.amount, 0));
    if (deductionAmount > 0 && !chosenIds.length) return res.status(400).json({ success: false, message: 'Select the bills a TDS / deduction applies to' });

    const pay = new VendorPayment({
      ...ownerScope(ctx),
      paymentCode: await nextCode(ctx, 'payment', 'VP'),
      vendor: vendor._id,
      vendorName: vendor.name,
      date: parseDay(body.date) || new Date(),
      amount,
      mode,
      reference: String(body.reference || '').trim(),
      channel,
      deductions,
      deductionAmount,
      bankAccount: bank?._id || null,
      bankAccountName: bank?.name || '',
      notes: String(body.notes || ''),
      allocations: [],
      unallocatedAmount: r2(amount + deductionAmount),
      createdBy: actor(req),
    });
    await pay.save();

    // Specific bills chosen, else oldest due first (bills are settled by cash paid + deductions)
    let left = r2(amount + deductionAmount);
    const chosen = (Array.isArray(body.allocations) ? body.allocations : []).filter((a) => isId(a.grn) && num(a.amount) > 0);
    const targets = chosen.length
      ? chosen
      : (await GoodsReceipt.find({ ...ownerScope(ctx), vendor: vendor._id, status: 'posted', balance: { $gt: 0.009 }, 'matching.status': { $ne: 'mismatch' } }).sort({ dueDate: 1, receivedDate: 1 }).select('_id balance').lean())
        .map((g) => ({ grn: g._id, amount: g.balance }));
    for (const t of targets) {
      if (left <= 0.009) break;
      const amt = r2(Math.min(left, num(t.amount)));
      const bill = await GoodsReceipt.findOneAndUpdate(
        { _id: t.grn, ...ownerScope(ctx), vendor: vendor._id, status: 'posted', balance: { $gte: amt - 0.009 } },
        { $inc: { amountPaid: amt, balance: -amt }, $push: { payments: { payment: pay._id, paymentCode: pay.paymentCode, amount: amt, date: pay.date } } },
        { new: true }
      );
      if (!bill) continue;
      if (bill.balance < 0.01) bill.balance = 0;
      bill.paymentStatus = payStatus(bill.netAmount - (bill.returnedAmount || 0), bill.amountPaid);
      await bill.save();
      pay.allocations.push({ grn: bill._id, grnCode: bill.grnCode, amount: amt });
      left = r2(left - amt);
    }
    pay.unallocatedAmount = r2(left);
    await pay.save();
    return res.status(201).json({
      success: true,
      message: `${pay.paymentCode}: ₹${amount} paid to ${vendor.name}${deductionAmount > 0 ? ` (+ ₹${deductionAmount} deducted)` : ''}${left > 0.009 ? ` (₹${left} kept as advance)` : ''}`,
      payment: pay,
    });
  } catch (err) {
    return sendError(res, err, 'record vendor payment');
  }
};

exports.listPayments = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query);
    const filter = { ...ownerScope(ctx), ...dateRange(req.query, 'date') };
    if (req.query.vendor && isId(req.query.vendor)) filter.vendor = req.query.vendor;
    if (req.query.mode) filter.mode = req.query.mode;
    if (req.query.channel) filter.channel = req.query.channel === 'cash' ? 'cash' : { $ne: 'cash' };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.advance === '1') filter.unallocatedAmount = { $gt: 0.009 };
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      filter.$or = [{ paymentCode: rx }, { vendorName: rx }, { reference: rx }, { 'allocations.grnCode': rx }];
    }
    const [payments, total, sums] = await Promise.all([
      VendorPayment.find(filter).sort({ date: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      VendorPayment.countDocuments(filter),
      VendorPayment.aggregate([{ $match: { ...filter, status: 'posted' } }, { $group: { _id: null, value: { $sum: '$amount' } } }]),
    ]);
    return res.json({ success: true, payments, totalPaid: r2(sums[0]?.value || 0), pagination: paging(page, limit, total) });
  } catch (err) {
    return sendError(res, err, 'load vendor payments');
  }
};

exports.cancelPayment = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid payment ID' });
    const pay = await VendorPayment.findOne({ _id: req.params.id, ...ownerScope(ctx) });
    if (!pay) return res.status(404).json({ success: false, message: 'Payment not found' });
    if (pay.status === 'cancelled') return res.status(409).json({ success: false, message: 'Already cancelled' });
    for (const a of pay.allocations) {
      const bill = await GoodsReceipt.findById(a.grn);
      if (!bill) continue;
      bill.amountPaid = Math.max(0, r2(bill.amountPaid - a.amount));
      if (bill.status === 'posted') {
        // add back only what this payment covered (returns stay adjusted)
        bill.balance = r2(bill.balance + a.amount);
      }
      bill.payments = bill.payments.filter((p) => String(p.payment) !== String(pay._id));
      bill.paymentStatus = payStatus(bill.netAmount - (bill.returnedAmount || 0), bill.amountPaid);
      await bill.save();
    }
    pay.status = 'cancelled';
    pay.notes = [pay.notes, `Cancelled: ${String(req.body?.reason || '').trim() || 'no reason given'}`].filter(Boolean).join(' · ');
    await pay.save();
    await logErpAudit({ ctx, req, module: 'procurement', entity: 'vendor_payment', entityId: pay._id, entryNo: pay.paymentCode, action: 'cancel', label: `${pay.paymentCode} · ₹${pay.amount}` });
    return res.json({ success: true, message: `${pay.paymentCode} cancelled — bills marked unpaid again`, payment: pay });
  } catch (err) {
    return sendError(res, err, 'cancel vendor payment');
  }
};

exports.applyAdvance = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid vendor' });
    const applied = await allocateAdvances(ctx, req.params.id);
    return res.json({ success: true, message: applied ? `₹${applied} advance adjusted against open bills` : 'No advance or no open bills to adjust' });
  } catch (err) {
    return sendError(res, err, 'adjust advance');
  }
};

exports.payStatus = payStatus;
