const Vendor = require('../../../models/procurement/vendor');
const PurchaseOrder = require('../../../models/procurement/purchaseOrder');
const GoodsReceipt = require('../../../models/procurement/goodsReceipt');
const VendorPayment = require('../../../models/procurement/vendorPayment');
const PurchaseReturn = require('../../../models/procurement/purchaseReturn');
const {
  ownerCtx, ownerScope, actor, isId, escapeRegex, parsePaging, paging, parseDay, nextCode, sendError, httpError,
} = require('./context');
const { r2 } = require('../../../utils/procurementCalc');

const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN_RE = /^[A-Z]{5}\d{4}[A-Z]$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());

// Pull only the fields a vendor form may set, normalised.
function pickVendor(body = {}) {
  const out = {
    activity: body.activity,
    taxType: body.taxType,
    currency: str(body.currency) || 'INR',
    status: body.status,
    name: str(body.name),
    chequeName: str(body.chequeName),
    alias: str(body.alias),
    pan: str(body.pan).toUpperCase(),
    cin: str(body.cin).toUpperCase(),
    gstin: str(body.gstin).toUpperCase(),
    state: str(body.state),
    creditDays: Math.max(0, parseInt(body.creditDays, 10) || 0),
    msme: {
      registered: !!body.msme?.registered,
      number: str(body.msme?.number),
      category: body.msme?.category || '',
    },
    addresses: (Array.isArray(body.addresses) ? body.addresses : [])
      .filter((a) => a && (str(a.line) || str(a.title)))
      .map((a) => ({
        addressType: a.addressType || 'office',
        title: str(a.title),
        gstin: str(a.gstin).toUpperCase(),
        line: str(a.line),
        city: str(a.city),
        state: str(a.state),
        pincode: str(a.pincode),
        taxCategory: a.taxCategory || 'registered',
        isDefault: !!a.isDefault,
      })),
    contacts: (Array.isArray(body.contacts) ? body.contacts : [])
      .filter((c) => c && str(c.fullName))
      .map((c) => ({
        fullName: str(c.fullName),
        designation: str(c.designation),
        email: str(c.email).toLowerCase(),
        phone: str(c.phone),
        hasWhatsapp: !!c.hasWhatsapp,
      })),
    account: {
      glName: str(body.account?.glName) || 'Creditors for Goods',
      parentAccount: str(body.account?.parentAccount) || 'Sundry Creditors',
      accountType: str(body.account?.accountType) || 'Payable',
    },
    bankAccounts: (Array.isArray(body.bankAccounts) ? body.bankAccounts : [])
      .filter((b) => b && (str(b.accountNumber) || str(b.bankName)))
      .map((b) => ({
        bankName: str(b.bankName),
        accountNumber: str(b.accountNumber),
        accountName: str(b.accountName),
        branch: str(b.branch),
        ifsc: str(b.ifsc).toUpperCase(),
        swift: str(b.swift).toUpperCase(),
        isPrimary: !!b.isPrimary,
      })),
    categories: (Array.isArray(body.categories) ? body.categories : []).filter(isId),
    openingBalance: Number(body.openingBalance) || 0,
    documents: (Array.isArray(body.documents) ? body.documents : [])
      .filter((d) => d && str(d.name) && str(d.url))
      .map((d) => ({ name: str(d.name), url: str(d.url), fileName: str(d.fileName) })),
    notes: str(body.notes),
  };
  Object.keys(out).forEach((k) => out[k] === undefined && delete out[k]);

  // Fill state from the GSTIN / default address when not given
  if (!out.state) out.state = out.addresses.find((a) => a.isDefault)?.state || out.addresses[0]?.state || '';
  if (out.addresses.length && !out.addresses.some((a) => a.isDefault)) out.addresses[0].isDefault = true;
  if (out.bankAccounts.length && !out.bankAccounts.some((b) => b.isPrimary)) out.bankAccounts[0].isPrimary = true;
  return out;
}

function validateVendor(v) {
  if (!v.name) return 'Vendor name is required';
  if (v.gstin && !GSTIN_RE.test(v.gstin)) return `GSTIN "${v.gstin}" is not valid`;
  if (v.taxType === 'registered' && !v.gstin) return 'GSTIN is required for a registered vendor';
  if (v.pan && !PAN_RE.test(v.pan)) return `PAN "${v.pan}" is not valid`;
  for (const a of v.addresses || []) {
    if (a.gstin && !GSTIN_RE.test(a.gstin)) return `Address GSTIN "${a.gstin}" is not valid`;
  }
  for (const b of v.bankAccounts || []) {
    if (b.ifsc && !IFSC_RE.test(b.ifsc)) return `IFSC "${b.ifsc}" is not valid`;
  }
  return null;
}

// Outstanding = opening balance + posted bills (GRNs) - posted payments - purchase returns
async function vendorBalances(ctx, vendorIds) {
  const match = { ...ownerScope(ctx), status: 'posted' };
  if (vendorIds) match.vendor = { $in: vendorIds };
  const [bills, pays, rets] = await Promise.all([
    GoodsReceipt.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$vendor',
          billed: { $sum: '$netAmount' },
          due: { $sum: '$balance' },
          overdue: { $sum: { $cond: [{ $and: [{ $gt: ['$balance', 0] }, { $lt: ['$dueDate', new Date()] }] }, '$balance', 0] } },
          bills: { $sum: 1 },
        },
      },
    ]),
    VendorPayment.aggregate([
      { $match: match },
      { $group: { _id: '$vendor', paid: { $sum: { $add: ['$amount', { $ifNull: ['$deductionAmount', 0] }] } }, advance: { $sum: '$unallocatedAmount' } } },
    ]),
    PurchaseReturn.aggregate([
      { $match: match },
      { $group: { _id: '$vendor', returned: { $sum: '$netAmount' }, credit: { $sum: '$vendorCredit' } } },
    ]),
  ]);
  const map = new Map();
  bills.forEach((b) => map.set(String(b._id), { billed: b.billed, due: b.due, overdue: b.overdue, bills: b.bills, paid: 0, advance: 0 }));
  pays.forEach((p) => {
    const row = map.get(String(p._id)) || { billed: 0, due: 0, overdue: 0, bills: 0 };
    row.paid = p.paid;
    row.advance = p.advance;
    map.set(String(p._id), row);
  });
  rets.forEach((x) => {
    const row = map.get(String(x._id)) || { billed: 0, due: 0, overdue: 0, bills: 0, paid: 0, advance: 0 };
    row.returned = x.returned;
    row.advance = (row.advance || 0) + x.credit; // debit note on an already-paid bill = credit with vendor
    map.set(String(x._id), row);
  });
  return map;
}

const outstandingOf = (vendor, bal = {}) => r2((vendor.openingBalance || 0) + (bal.billed || 0) - (bal.paid || 0) - (bal.returned || 0));

exports.listVendors = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query);
    const filter = ownerScope(ctx);
    if (req.query.status) filter.status = req.query.status;
    if (req.query.activity) filter.activity = req.query.activity;
    if (req.query.taxType) filter.taxType = req.query.taxType;
    if (req.query.msme === 'yes') filter['msme.registered'] = true;
    if (req.query.category && isId(req.query.category)) filter.categories = req.query.category;
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      filter.$or = [{ name: rx }, { vendorCode: rx }, { alias: rx }, { gstin: rx }, { pan: rx }, { 'contacts.phone': rx }, { 'contacts.email': rx }];
    }
    const [vendors, total] = await Promise.all([
      Vendor.find(filter).sort({ name: 1 }).skip(skip).limit(limit).populate('categories', 'name').lean(),
      Vendor.countDocuments(filter),
    ]);
    const balances = await vendorBalances(ctx, vendors.map((v) => v._id));
    const rows = vendors.map((v) => {
      const bal = balances.get(String(v._id)) || {};
      return {
        ...v,
        primaryContact: v.contacts?.[0] || null,
        outstanding: outstandingOf(v, bal),
        overdue: r2(bal.overdue || 0),
        bills: bal.bills || 0,
      };
    });
    return res.json({ success: true, vendors: rows, pagination: paging(page, limit, total) });
  } catch (err) {
    return sendError(res, err, 'load vendors');
  }
};

// Light list for dropdowns
exports.vendorOptions = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const filter = { ...ownerScope(ctx), status: { $in: ['running', 'on_hold'] } };
    if (req.query.all === '1') delete filter.status;
    const vendors = await Vendor.find(filter)
      .select('vendorCode name gstin state creditDays status addresses contacts taxType')
      .sort({ name: 1 })
      .lean();
    return res.json({
      success: true,
      vendors: vendors.map((v) => {
        const addr = v.addresses?.find((a) => a.isDefault) || v.addresses?.[0];
        return {
          _id: v._id,
          vendorCode: v.vendorCode,
          name: v.name,
          gstin: v.gstin,
          state: v.state || addr?.state || '',
          creditDays: v.creditDays,
          status: v.status,
          taxType: v.taxType,
          address: addr ? [addr.line, addr.city, addr.state, addr.pincode].filter(Boolean).join(', ') : '',
          email: v.contacts?.[0]?.email || '',
          phone: v.contacts?.[0]?.phone || '',
        };
      }),
    });
  } catch (err) {
    return sendError(res, err, 'load vendor list');
  }
};

exports.createVendor = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const data = pickVendor(req.body);
    const problem = validateVendor(data);
    if (problem) return res.status(400).json({ success: false, message: problem });
    if (data.gstin) {
      const dup = await Vendor.findOne({ ...ownerScope(ctx), gstin: data.gstin }).select('vendorCode name').lean();
      if (dup) return res.status(409).json({ success: false, message: `GSTIN already used by ${dup.vendorCode} ${dup.name}` });
    }
    const vendor = await Vendor.create({
      ...data,
      ...ownerScope(ctx),
      vendorCode: await nextCode(ctx, 'vendor', 'VM'),
      status: data.status || 'running',
      createdBy: actor(req),
      updatedBy: actor(req),
    });
    return res.status(201).json({ success: true, message: `Vendor ${vendor.vendorCode} created`, vendor });
  } catch (err) {
    return sendError(res, err, 'create vendor');
  }
};

async function findVendor(ctx, id) {
  if (!isId(id)) throw httpError(400, 'Invalid vendor ID');
  const vendor = await Vendor.findOne({ _id: id, ...ownerScope(ctx) });
  if (!vendor) throw httpError(404, 'Vendor not found');
  return vendor;
}
exports.findVendor = findVendor;

exports.getVendor = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const vendor = await findVendor(ctx, req.params.id);
    await vendor.populate('categories', 'name');
    const [balances, poStats, recentPos] = await Promise.all([
      vendorBalances(ctx, [vendor._id]),
      PurchaseOrder.aggregate([
        { $match: { ...ownerScope(ctx), vendor: vendor._id, status: { $ne: 'cancelled' } } },
        { $group: { _id: '$status', count: { $sum: 1 }, value: { $sum: '$netAmount' } } },
      ]),
      PurchaseOrder.find({ ...ownerScope(ctx), vendor: vendor._id })
        .select('poCode poDate status netAmount')
        .sort({ poDate: -1 })
        .limit(10)
        .lean(),
    ]);
    const bal = balances.get(String(vendor._id)) || {};
    return res.json({
      success: true,
      vendor,
      stats: {
        outstanding: outstandingOf(vendor, bal),
        overdue: r2(bal.overdue || 0),
        billed: r2(bal.billed || 0),
        paid: r2(bal.paid || 0),
        returned: r2(bal.returned || 0),
        advance: r2(bal.advance || 0),
        poByStatus: poStats,
      },
      recentPos,
    });
  } catch (err) {
    return sendError(res, err, 'load vendor');
  }
};

exports.updateVendor = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const vendor = await findVendor(ctx, req.params.id);
    const data = pickVendor({ ...vendor.toObject(), ...req.body });
    const problem = validateVendor(data);
    if (problem) return res.status(400).json({ success: false, message: problem });
    if (data.gstin && data.gstin !== vendor.gstin) {
      const dup = await Vendor.findOne({ ...ownerScope(ctx), gstin: data.gstin, _id: { $ne: vendor._id } }).select('vendorCode name').lean();
      if (dup) return res.status(409).json({ success: false, message: `GSTIN already used by ${dup.vendorCode} ${dup.name}` });
    }
    Object.assign(vendor, data, { updatedBy: actor(req) });
    await vendor.save();
    return res.json({ success: true, message: 'Vendor updated', vendor });
  } catch (err) {
    return sendError(res, err, 'update vendor');
  }
};

exports.setVendorStatus = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { status } = req.body || {};
    if (!['running', 'on_hold', 'blocked', 'inactive'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }
    const vendor = await findVendor(ctx, req.params.id);
    vendor.status = status;
    vendor.updatedBy = actor(req);
    await vendor.save();
    return res.json({ success: true, message: `Vendor marked ${status.replace('_', ' ')}`, vendor });
  } catch (err) {
    return sendError(res, err, 'update vendor status');
  }
};

exports.deleteVendor = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const vendor = await findVendor(ctx, req.params.id);
    const [pos, grns, pays, rets] = await Promise.all([
      PurchaseOrder.countDocuments({ vendor: vendor._id }),
      GoodsReceipt.countDocuments({ vendor: vendor._id }),
      VendorPayment.countDocuments({ vendor: vendor._id }),
      PurchaseReturn.countDocuments({ vendor: vendor._id }),
    ]);
    if (pos || grns || pays || rets) {
      return res.status(409).json({
        success: false,
        message: 'Vendor has purchase orders, receipts or payments. Mark it Inactive instead of deleting.',
      });
    }
    await vendor.deleteOne();
    const Product = require('../../../models/product');
    await Product.updateMany({ preferredVendor: vendor._id }, { $set: { preferredVendor: null } });
    return res.json({ success: true, message: `Vendor ${vendor.vendorCode} deleted` });
  } catch (err) {
    return sendError(res, err, 'delete vendor');
  }
};

// Running ledger: opening balance, bills (credit), payments (debit)
exports.vendorLedger = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const vendor = await findVendor(ctx, req.params.id);
    const scope = { ...ownerScope(ctx), vendor: vendor._id, status: 'posted' };
    const from = parseDay(req.query.from);
    const to = parseDay(req.query.to, true);
    const [grns, payments, returns] = await Promise.all([
      GoodsReceipt.find(scope).select('grnCode poCode receivedDate vendorInvoiceNumber netAmount balance dueDate').lean(),
      VendorPayment.find(scope).select('paymentCode date amount mode reference channel bankAccountName deductions deductionAmount allocations notes').lean(),
      PurchaseReturn.find(scope).select('returnCode grnCode returnDate debitNoteNumber netAmount').lean(),
    ]);
    const entries = [
      ...grns.map((g) => ({
        date: g.receivedDate,
        type: 'bill',
        ref: g.grnCode,
        refId: g._id,
        narration: `GRN ${g.grnCode}${g.poCode ? ` (PO ${g.poCode})` : ''}${g.vendorInvoiceNumber ? ` · Inv ${g.vendorInvoiceNumber}` : ''}`,
        credit: g.netAmount,
        debit: 0,
        dueDate: g.dueDate,
        pending: g.balance,
      })),
      ...payments.flatMap((p) => {
        const settles = (p.allocations || []).map((a) => a.grnCode).filter(Boolean).join(', ');
        const isCash = p.channel === 'cash' || p.mode === 'cash';
        const rows = [{
          date: p.date,
          type: isCash ? 'cash_payment' : 'bank_payment',
          ref: p.paymentCode,
          refId: p._id,
          narration: `${isCash ? 'Cash' : 'Bank'} payment ${p.paymentCode}${p.bankAccountName ? ` · ${p.bankAccountName}` : ''}${!isCash ? ` · ${p.mode.replace('_', ' ')}` : ''}${p.reference ? ` · ${p.reference}` : ''}${settles ? ` · against ${settles}` : ' · advance'}`,
          credit: 0,
          debit: p.amount,
        }];
        for (const d of p.deductions || []) {
          rows.push({ date: p.date, type: d.type === 'tds' ? 'tds' : 'deduction', ref: p.paymentCode, refId: p._id, narration: `${d.type === 'tds' ? 'TDS deducted' : d.type === 'discount' ? 'Discount taken' : 'Deduction'} on ${p.paymentCode}${d.note ? ` · ${d.note}` : ''}`, credit: 0, debit: d.amount });
        }
        return rows;
      }),
      ...returns.map((x) => ({
        date: x.returnDate,
        type: 'return',
        ref: x.returnCode,
        refId: x._id,
        narration: `Purchase return ${x.returnCode} (GRN ${x.grnCode})${x.debitNoteNumber && x.debitNoteNumber !== x.returnCode ? ` · DN ${x.debitNoteNumber}` : ''}`,
        credit: 0,
        debit: x.netAmount,
      })),
    ].sort((a, b) => new Date(a.date) - new Date(b.date));
    let running = vendor.openingBalance || 0;
    // Entries before the chosen start date fold into the opening balance
    const before = from ? entries.filter((e) => new Date(e.date) < from) : [];
    for (const e of before) running = r2(running + e.credit - e.debit);
    const inRange = entries.filter((e) => (!from || new Date(e.date) >= from) && (!to || new Date(e.date) <= to));
    const rows = [
      { date: from || vendor.createdAt, type: 'opening', ref: '', narration: from ? 'Balance brought forward' : 'Opening balance', credit: running > 0 ? running : 0, debit: running < 0 ? -running : 0, balance: r2(running) },
    ];
    const openingBalance = r2(running);
    for (const e of inRange) {
      running = r2(running + e.credit - e.debit);
      rows.push({ ...e, balance: running });
    }
    const totals = inRange.reduce((t, e) => ({ credit: r2(t.credit + e.credit), debit: r2(t.debit + e.debit) }), { credit: 0, debit: 0 });
    return res.json({ success: true, vendor: { _id: vendor._id, vendorCode: vendor.vendorCode, name: vendor.name }, ledger: rows, openingBalance, totals, closingBalance: r2(running) });
  } catch (err) {
    return sendError(res, err, 'load vendor ledger');
  }
};

exports.vendorBalances = vendorBalances;
exports.outstandingOf = outstandingOf;
