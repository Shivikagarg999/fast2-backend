const mongoose = require('mongoose');
const { BankAccount, BankEntry } = require('../../../models/procurement/bank');
const VendorPayment = require('../../../models/procurement/vendorPayment');
const { ownerCtx, ownerScope, actor, isId, parsePaging, paging, parseDay, sendError } = require('./context');
const { r2, num } = require('../../../utils/procurementCalc');

const s = (v) => (v === undefined || v === null ? '' : String(v).trim());

// balance = opening + money in − money out − vendor payments
async function balances(ctx, ids) {
  const scope = ownerScope(ctx);
  const match = ids ? { account: { $in: ids } } : {};
  const [entries, pays] = await Promise.all([
    BankEntry.aggregate([{ $match: { ...scope, ...match, status: 'posted' } }, { $group: { _id: { a: '$account', d: '$direction' }, v: { $sum: '$amount' } } }]),
    VendorPayment.aggregate([{ $match: { ...scope, ...(ids ? { bankAccount: { $in: ids } } : { bankAccount: { $ne: null } }), status: 'posted' } }, { $group: { _id: '$bankAccount', v: { $sum: '$amount' } } }]),
  ]);
  const out = new Map();
  const get = (id) => out.get(String(id)) || { moneyIn: 0, moneyOut: 0, vendorPaid: 0 };
  for (const e of entries) {
    const b = get(e._id.a);
    if (e._id.d === 'in') b.moneyIn = r2(b.moneyIn + e.v);
    else b.moneyOut = r2(b.moneyOut + e.v);
    out.set(String(e._id.a), b);
  }
  for (const p of pays) {
    const b = get(p._id);
    b.vendorPaid = r2(b.vendorPaid + p.v);
    out.set(String(p._id), b);
  }
  return out;
}

exports.listAccounts = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const filter = { ...ownerScope(ctx) };
    if (req.query.active === '1') filter.isActive = true;
    const accounts = await BankAccount.find(filter).sort({ name: 1 }).lean();
    const bal = await balances(ctx);
    const rows = accounts.map((a) => {
      const b = bal.get(String(a._id)) || { moneyIn: 0, moneyOut: 0, vendorPaid: 0 };
      return { ...a, ...b, balance: r2((a.openingBalance || 0) + b.moneyIn - b.moneyOut - b.vendorPaid) };
    });
    return res.json({ success: true, accounts: rows, totalBalance: r2(rows.filter((r) => r.isActive).reduce((t, r) => t + r.balance, 0)) });
  } catch (err) {
    return sendError(res, err, 'load bank accounts');
  }
};

exports.saveAccount = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const b = req.body || {};
    const data = {
      name: s(b.name),
      type: ['bank', 'cash', 'upi'].includes(b.type) ? b.type : 'bank',
      bankName: s(b.bankName),
      accountNumber: s(b.accountNumber),
      ifsc: s(b.ifsc).toUpperCase(),
      branch: s(b.branch),
      openingBalance: r2(num(b.openingBalance)),
      isActive: b.isActive !== false,
    };
    if (!data.name) return res.status(400).json({ success: false, message: 'Account name is required' });
    let doc;
    if (req.params.id) {
      if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid account' });
      doc = await BankAccount.findOneAndUpdate({ _id: req.params.id, ...ownerScope(ctx) }, { $set: data }, { new: true });
      if (!doc) return res.status(404).json({ success: false, message: 'Account not found' });
    } else {
      doc = await BankAccount.create({ ...ownerScope(ctx), ...data, createdBy: actor(req) });
    }
    return res.json({ success: true, message: 'Account saved', account: doc });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, message: 'An account with this name already exists' });
    return sendError(res, err, 'save bank account');
  }
};

exports.deleteAccount = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid account' });
    const scope = { ...ownerScope(ctx) };
    const acc = await BankAccount.findOne({ _id: req.params.id, ...scope });
    if (!acc) return res.status(404).json({ success: false, message: 'Account not found' });
    const used = (await VendorPayment.exists({ ...scope, bankAccount: acc._id })) || (await BankEntry.exists({ ...scope, account: acc._id }));
    if (used) {
      acc.isActive = false;
      await acc.save();
      return res.json({ success: true, message: `${acc.name} has transactions — marked inactive instead` });
    }
    await acc.deleteOne();
    return res.json({ success: true, message: 'Deleted' });
  } catch (err) {
    return sendError(res, err, 'delete bank account');
  }
};

// Statement: opening, then payments out and manual entries in date order, with running balance
exports.statement = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid account' });
    const scope = ownerScope(ctx);
    const acc = await BankAccount.findOne({ _id: req.params.id, ...scope }).lean();
    if (!acc) return res.status(404).json({ success: false, message: 'Account not found' });
    const [entries, pays] = await Promise.all([
      BankEntry.find({ ...scope, account: acc._id }).lean(),
      VendorPayment.find({ ...scope, bankAccount: acc._id }).select('paymentCode vendorName date amount mode reference status').lean(),
    ]);
    const lines = [
      ...entries.map((e) => ({ id: e._id, kind: 'entry', date: e.date, ref: e.reference, label: `${e.category.replace('_', ' ')}${e.party ? ` · ${e.party}` : ''}`, notes: e.notes, in: e.direction === 'in' ? e.amount : 0, out: e.direction === 'out' ? e.amount : 0, status: e.status })),
      ...pays.map((p) => ({ id: p._id, kind: 'payment', date: p.date, ref: p.reference, label: `${p.paymentCode} · ${p.vendorName}`, notes: p.mode.replace('_', ' '), in: 0, out: p.amount, status: p.status })),
    ].sort((a, b) => new Date(a.date) - new Date(b.date));
    let run = acc.openingBalance || 0;
    for (const l of lines) {
      if (l.status === 'posted') run = r2(run + l.in - l.out);
      l.balance = run;
    }
    const { page, limit, skip } = parsePaging(req.query, 50);
    const desc = lines.slice().reverse();
    return res.json({ success: true, account: acc, balance: run, lines: desc.slice(skip, skip + limit), pagination: paging(page, limit, desc.length) });
  } catch (err) {
    return sendError(res, err, 'load statement');
  }
};

exports.createEntry = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const b = req.body || {};
    const scope = ownerScope(ctx);
    const amount = r2(num(b.amount));
    if (!(amount > 0)) return res.status(400).json({ success: false, message: 'Amount must be more than 0' });
    if (!isId(b.account)) return res.status(400).json({ success: false, message: 'Select an account' });
    const acc = await BankAccount.findOne({ _id: b.account, ...scope, isActive: true });
    if (!acc) return res.status(404).json({ success: false, message: 'Account not found or inactive' });
    const base = { ...scope, date: parseDay(b.date) || new Date(), party: s(b.party), reference: s(b.reference), notes: s(b.notes), createdBy: actor(req) };
    if (b.category === 'transfer') {
      if (!isId(b.toAccount) || String(b.toAccount) === String(acc._id)) return res.status(400).json({ success: false, message: 'Pick a different account to transfer to' });
      const to = await BankAccount.findOne({ _id: b.toAccount, ...scope, isActive: true });
      if (!to) return res.status(404).json({ success: false, message: 'Destination account not found' });
      const transferId = new mongoose.Types.ObjectId();
      await BankEntry.create([
        { ...base, account: acc._id, direction: 'out', amount, category: 'transfer', party: `To ${to.name}`, transferId },
        { ...base, account: to._id, direction: 'in', amount, category: 'transfer', party: `From ${acc.name}`, transferId },
      ]);
      return res.status(201).json({ success: true, message: `₹${amount} moved from ${acc.name} to ${to.name}` });
    }
    if (!['in', 'out'].includes(b.direction)) return res.status(400).json({ success: false, message: 'Choose money in or money out' });
    const category = ['customer_receipt', 'deposit', 'withdrawal', 'expense', 'other'].includes(b.category) ? b.category : 'other';
    const entry = await BankEntry.create({ ...base, account: acc._id, direction: b.direction, amount, category });
    return res.status(201).json({ success: true, message: `₹${amount} ${b.direction === 'in' ? 'added to' : 'taken from'} ${acc.name}`, entry });
  } catch (err) {
    return sendError(res, err, 'save bank entry');
  }
};

exports.cancelEntry = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid entry' });
    const e = await BankEntry.findOne({ _id: req.params.id, ...ownerScope(ctx) });
    if (!e) return res.status(404).json({ success: false, message: 'Entry not found' });
    if (e.status === 'cancelled') return res.status(409).json({ success: false, message: 'Already cancelled' });
    const ids = e.transferId ? (await BankEntry.find({ transferId: e.transferId }).select('_id').lean()).map((x) => x._id) : [e._id];
    await BankEntry.updateMany({ _id: { $in: ids }, ...ownerScope(ctx) }, { $set: { status: 'cancelled' } });
    return res.json({ success: true, message: 'Entry cancelled' });
  } catch (err) {
    return sendError(res, err, 'cancel bank entry');
  }
};

exports.balances = balances;
