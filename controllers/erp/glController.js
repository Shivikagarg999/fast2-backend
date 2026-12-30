const GlAccount = require('../../models/gl/account');
const GlJournalEntry = require('../../models/gl/journalEntry');
const GoodsReceipt = require('../../models/procurement/goodsReceipt');
const PurchaseReturn = require('../../models/procurement/purchaseReturn');
const VendorPayment = require('../../models/procurement/vendorPayment');
const { BankAccount, BankEntry } = require('../../models/procurement/bank');
const Order = require('../../models/order');
const ShopBill = require('../../models/shopBill');
const ShopExpense = require('../../models/shopExpense');
const { ownerCtx, ownerScope, actor, isId, parseDay, parsePaging, paging, nextCode, sendError } = require('./procurement/context');
const { r2, num } = require('../../utils/procurementCalc');
const ErpAuditLog = require('../../models/erpAuditLog');
const TaxMaster = require('../../models/gl/taxMaster');
const { logErpAudit } = require('../../utils/erpAudit');

const s = (v) => (v === undefined || v === null ? '' : String(v).trim());

const DEFAULT_ACCOUNTS = [
  { code: '1001', name: 'Cash in Hand', group: 'asset', subGroup: 'Cash & Bank', openingType: 'Dr', isSystem: true },
  { code: '1002', name: 'Bank Accounts', group: 'asset', subGroup: 'Cash & Bank', openingType: 'Dr', isSystem: true },
  { code: '1100', name: 'Accounts Receivable (Debtors)', group: 'asset', subGroup: 'Current Assets', openingType: 'Dr', isSystem: true },
  { code: '1200', name: 'Inventory / Stock', group: 'asset', subGroup: 'Current Assets', openingType: 'Dr', isSystem: true },
  { code: '1300', name: 'Input GST Receivable', group: 'asset', subGroup: 'Duties & Taxes', openingType: 'Dr', isSystem: true },
  { code: '2000', name: 'Accounts Payable (Creditors)', group: 'liability', subGroup: 'Current Liabilities', openingType: 'Cr', isSystem: true },
  { code: '2100', name: 'Output GST Payable', group: 'liability', subGroup: 'Duties & Taxes', openingType: 'Cr', isSystem: true },
  { code: '2200', name: 'TDS Payable', group: 'liability', subGroup: 'Duties & Taxes', openingType: 'Cr', isSystem: true },
  { code: '3000', name: "Owner's Capital / Equity", group: 'equity', subGroup: 'Capital Account', openingType: 'Cr', isSystem: true },
  { code: '4000', name: 'Sales Revenue', group: 'income', subGroup: 'Direct Income', openingType: 'Cr', isSystem: true },
  { code: '4100', name: 'Purchase Returns & Rebates', group: 'income', subGroup: 'Indirect Income', openingType: 'Cr', isSystem: true },
  { code: '5000', name: 'Purchases (COGS)', group: 'expense', subGroup: 'Direct Expenses', openingType: 'Dr', isSystem: true },
  { code: '5100', name: 'Operating & Shop Expenses', group: 'expense', subGroup: 'Indirect Expenses', openingType: 'Dr', isSystem: true },
  { code: '5200', name: 'Delivery & Other Charges', group: 'expense', subGroup: 'Indirect Expenses', openingType: 'Dr', isSystem: true },
];

async function ensureSeededAccounts(ctx, req) {
  const scope = ownerScope(ctx);
  const existing = await GlAccount.find(scope).sort({ code: 1 }).lean();
  if (existing.length > 0) return existing;

  const docs = DEFAULT_ACCOUNTS.map((a) => ({
    ...scope,
    ...a,
    openingBalance: 0,
    createdBy: req ? actor(req) : {},
  }));
  await GlAccount.insertMany(docs, { ordered: false }).catch(() => {});
  return GlAccount.find(scope).sort({ code: 1 }).lean();
}

function buildPostingsFromErp({
  byCode,
  grns,
  returns,
  payments,
  bankMap,
  bankEntries,
  orders,
  shopBills,
  shopExpenses,
  journals,
}) {
  const postings = [];
  const acc = (code) => byCode.get(code) || null;
  const push = (date, voucherNo, voucherType, source, refId, account, debit, credit, narration, partyName = '', costCentre = null) => {
    if (!account) return;
    const d = r2(debit);
    const c = r2(credit);
    if (d <= 0 && c <= 0) return;
    postings.push({
      date: new Date(date),
      voucherNo,
      voucherType,
      source,
      refId,
      accountId: String(account._id),
      accountCode: account.code,
      accountName: account.name,
      debit: d,
      credit: c,
      narration,
      partyName,
      costCentre: costCentre && costCentre.id ? costCentre : null,
    });
  };

  // 1. Purchase Bills (GRNs)
  for (const g of grns) {
    const total = r2(g.grandTotal || 0);
    if (total <= 0) continue;
    const tax = r2(g.taxTotal || 0);
    const taxable = r2(Math.max(0, total - tax));
    const narr = `Purchase Bill ${g.grnCode}${g.vendorInvoiceNumber ? ` (Inv ${g.vendorInvoiceNumber})` : ''}`;
    push(g.receivedDate || g.createdAt, g.grnCode, 'purchase', 'auto', String(g._id), acc('5000'), taxable, 0, narr, g.vendorName);
    if (tax > 0) {
      push(g.receivedDate || g.createdAt, g.grnCode, 'purchase', 'auto', String(g._id), acc('1300'), tax, 0, narr, g.vendorName);
    }
    push(g.receivedDate || g.createdAt, g.grnCode, 'purchase', 'auto', String(g._id), acc('2000'), 0, total, narr, g.vendorName);
  }

  // 2. Purchase Returns (Debit Notes)
  for (const r of returns) {
    const total = r2(r.grandTotal || 0);
    if (total <= 0) continue;
    const tax = r2(r.taxTotal || 0);
    const taxable = r2(Math.max(0, total - tax));
    const narr = `Purchase Return ${r.returnCode}${r.grnCode ? ` agst ${r.grnCode}` : ''}`;
    push(r.returnDate || r.createdAt, r.returnCode, 'debit_note', 'auto', String(r._id), acc('2000'), total, 0, narr, r.vendorName);
    push(r.returnDate || r.createdAt, r.returnCode, 'debit_note', 'auto', String(r._id), acc('4100'), 0, taxable, narr, r.vendorName);
    if (tax > 0) {
      push(r.returnDate || r.createdAt, r.returnCode, 'debit_note', 'auto', String(r._id), acc('1300'), 0, tax, narr, r.vendorName);
    }
  }

  // 3. Vendor Payments
  for (const p of payments) {
    const amt = r2(p.amount || 0);
    const ded = r2(p.deductionAmount || 0);
    const totalSettled = r2(amt + ded);
    if (totalSettled <= 0) continue;
    const isCash = p.channel === 'cash' || p.mode === 'cash';
    const payAcc = isCash ? acc('1001') : acc('1002');
    const narr = `Vendor Payment ${p.paymentCode} (${p.mode || p.channel})`;
    push(p.date || p.createdAt, p.paymentCode, 'payment', 'auto', String(p._id), acc('2000'), totalSettled, 0, narr, p.vendorName);
    if (amt > 0) {
      push(p.date || p.createdAt, p.paymentCode, 'payment', 'auto', String(p._id), payAcc, 0, amt, narr, p.vendorName);
    }
    if (ded > 0) {
      push(p.date || p.createdAt, p.paymentCode, 'payment', 'auto', String(p._id), acc('2200'), 0, ded, `${narr} · TDS/Ded`, p.vendorName);
    }
  }

  // 4. Bank / Cash manual entries
  for (const e of bankEntries) {
    const amt = r2(e.amount || 0);
    if (amt <= 0) continue;
    const ba = bankMap.get(String(e.account));
    const isCash = ba?.type === 'cash';
    const primaryAcc = isCash ? acc('1001') : acc('1002');
    let contraAcc = acc('3000');
    if (e.category === 'customer_receipt') contraAcc = acc('1100');
    else if (e.category === 'expense') contraAcc = acc('5100');
    else if (e.category === 'transfer') contraAcc = isCash ? acc('1002') : acc('1001');
    const ref = e.reference || `BNK-${String(e._id).slice(-5).toUpperCase()}`;
    const narr = `${e.category || 'bank'} · ${e.notes || ba?.name || ''}`.trim();
    if (e.direction === 'in') {
      push(e.date || e.createdAt, ref, 'receipt', 'auto', String(e._id), primaryAcc, amt, 0, narr, e.party);
      push(e.date || e.createdAt, ref, 'receipt', 'auto', String(e._id), contraAcc, 0, amt, narr, e.party);
    } else {
      push(e.date || e.createdAt, ref, 'payment', 'auto', String(e._id), contraAcc, amt, 0, narr, e.party);
      push(e.date || e.createdAt, ref, 'payment', 'auto', String(e._id), primaryAcc, 0, amt, narr, e.party);
    }
  }

  // 5. GMKart Marketplace Orders
  for (const o of orders) {
    const total = r2(o.finalAmount || o.total || 0);
    if (total <= 0) continue;
    const gst = r2(o.totalGst || 0);
    const salesNet = r2(Math.max(0, total - gst));
    const ref = o.orderId || `ORD-${String(o._id).slice(-5).toUpperCase()}`;
    const narr = `Marketplace Order ${ref} (${o.paymentMethod || 'cod'})`;
    const drAcc = o.paymentStatus === 'paid' && o.paymentMethod === 'online' ? acc('1002') : acc('1100');
    push(o.createdAt, ref, 'sales', 'auto', String(o._id), drAcc, total, 0, narr);
    push(o.createdAt, ref, 'sales', 'auto', String(o._id), acc('4000'), 0, salesNet, narr);
    if (gst > 0) {
      push(o.createdAt, ref, 'sales', 'auto', String(o._id), acc('2100'), 0, gst, narr);
    }
  }

  // 6. Shop Counter Bills
  for (const b of shopBills) {
    const total = r2(b.grandTotal || 0);
    if (total <= 0) continue;
    const gst = r2(b.taxTotal || 0);
    const salesNet = r2(Math.max(0, total - gst));
    const narr = `Shop Bill ${b.billNumber}`;
    const drAcc = b.paymentStatus === 'paid' ? acc('1001') : acc('1100');
    push(b.billDate || b.createdAt, b.billNumber, 'sales', 'auto', String(b._id), drAcc, total, 0, narr, b.customer?.name);
    push(b.billDate || b.createdAt, b.billNumber, 'sales', 'auto', String(b._id), acc('4000'), 0, salesNet, narr, b.customer?.name);
    if (gst > 0) {
      push(b.billDate || b.createdAt, b.billNumber, 'sales', 'auto', String(b._id), acc('2100'), 0, gst, narr, b.customer?.name);
    }
  }

  // 7. Shop Expenses
  for (const ex of shopExpenses) {
    const amt = r2(ex.amount || 0);
    if (amt <= 0) continue;
    const ref = ex.reference || `EXP-${String(ex._id).slice(-5).toUpperCase()}`;
    const payAcc = ex.paymentMode === 'cash' ? acc('1001') : acc('1002');
    const narr = `Expense (${ex.category}): ${ex.description}`;
    push(ex.date || ex.createdAt, ref, 'payment', 'auto', String(ex._id), acc('5100'), amt, 0, narr);
    push(ex.date || ex.createdAt, ref, 'payment', 'auto', String(ex._id), payAcc, 0, amt, narr);
  }

  // 8. Manual Journal Vouchers
  for (const j of journals) {
    for (const ln of j.lines || []) {
      const a = byCode.get(ln.accountCode) || { _id: ln.account, code: ln.accountCode, name: ln.accountName };
      push(
        j.date || j.createdAt,
        j.voucherNo,
        j.voucherType || 'journal',
        'manual',
        String(j._id),
        a,
        ln.debit || 0,
        ln.credit || 0,
        ln.note || j.narration || j.voucherNo,
        ln.partyName || '',
        j.costCentre || null
      );
    }
  }

  postings.sort((a, b) => a.date - b.date);
  return postings;
}

async function loadLedgerDataset(ctx, req) {
  const accounts = await ensureSeededAccounts(ctx, req);
  const byCode = new Map(accounts.map((a) => [a.code, a]));
  const scope = ownerScope(ctx);
  const orderFilter = { status: { $ne: 'cancelled' } };
  if (ctx.ownerType === 'seller') orderFilter.seller = ctx.seller;

  const shopFilter = ctx.shopId ? { shop: ctx.shopId } : ctx.ownerType === 'seller' ? { seller: ctx.seller } : null;

  const [grns, returns, payments, bankAccounts, bankEntries, orders, shopBills, shopExpenses, journals] = await Promise.all([
    GoodsReceipt.find({ ...scope, status: { $ne: 'cancelled' } })
      .select('grnCode vendorName vendorInvoiceNumber receivedDate createdAt grandTotal taxTotal')
      .lean(),
    PurchaseReturn.find({ ...scope, status: 'posted' })
      .select('returnCode grnCode vendorName returnDate createdAt grandTotal taxTotal')
      .lean(),
    VendorPayment.find({ ...scope, status: 'posted' })
      .select('paymentCode vendorName date createdAt amount deductionAmount channel mode')
      .lean(),
    BankAccount.find(scope).select('_id name type').lean(),
    BankEntry.find({ ...scope, status: 'posted' })
      .select('account direction amount date createdAt category party reference notes')
      .lean(),
    Order.find(orderFilter)
      .select('orderId finalAmount total totalGst paymentMethod paymentStatus createdAt')
      .limit(2000)
      .lean(),
    shopFilter
      ? ShopBill.find({ ...shopFilter, status: 'active' })
          .select('billNumber billDate createdAt grandTotal taxTotal paymentStatus customer.name')
          .lean()
      : Promise.resolve([]),
    shopFilter
      ? ShopExpense.find(shopFilter)
          .select('date createdAt category description amount paymentMode reference')
          .lean()
      : Promise.resolve([]),
    GlJournalEntry.find({ ...scope, status: 'posted' }).lean(),
  ]);

  const bankMap = new Map(bankAccounts.map((b) => [String(b._id), b]));
  const postings = buildPostingsFromErp({
    byCode,
    grns,
    returns,
    payments,
    bankMap,
    bankEntries,
    orders,
    shopBills,
    shopExpenses,
    journals,
  });

  return { accounts, postings };
}

function summarizeAccounts(accounts, postings, { fromDate = null, toDate = null } = {}) {
  const stats = new Map();
  for (const a of accounts) {
    const ob = r2(a.openingBalance || 0);
    const signedOb = a.openingType === 'Cr' ? -ob : ob;
    stats.set(String(a._id), {
      openingSigned: signedOb,
      periodDebit: 0,
      periodCredit: 0,
    });
  }

  for (const p of postings) {
    const st = stats.get(p.accountId);
    if (!st) continue;
    if (toDate && p.date > toDate) continue;
    if (fromDate && p.date < fromDate) {
      st.openingSigned = r2(st.openingSigned + p.debit - p.credit);
    } else {
      st.periodDebit = r2(st.periodDebit + p.debit);
      st.periodCredit = r2(st.periodCredit + p.credit);
    }
  }

  return accounts.map((a) => {
    const st = stats.get(String(a._id)) || { openingSigned: 0, periodDebit: 0, periodCredit: 0 };
    const closingSigned = r2(st.openingSigned + st.periodDebit - st.periodCredit);
    return {
      ...a,
      openingDebit: st.openingSigned >= 0 ? st.openingSigned : 0,
      openingCredit: st.openingSigned < 0 ? Math.abs(st.openingSigned) : 0,
      debit: st.periodDebit,
      credit: st.periodCredit,
      closingBalance: Math.abs(closingSigned),
      closingType: closingSigned >= 0 ? 'Dr' : 'Cr',
      closingSigned,
    };
  });
}

exports.listAccounts = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { accounts, postings } = await loadLedgerDataset(ctx, req);
    const rows = summarizeAccounts(accounts, postings);
    return res.json({ success: true, accounts: rows });
  } catch (err) {
    return sendError(res, err, 'load G/L accounts');
  }
};

exports.saveAccount = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const b = req.body || {};
    const group = ['asset', 'liability', 'equity', 'income', 'expense'].includes(b.group) ? b.group : 'expense';
    const data = {
      code: s(b.code),
      name: s(b.name),
      group,
      subGroup: s(b.subGroup),
      openingBalance: r2(Math.max(0, num(b.openingBalance))),
      openingType: b.openingType === 'Cr' ? 'Cr' : 'Dr',
      description: s(b.description),
      isActive: b.isActive !== false,
    };
    if (!data.code || !data.name) {
      return res.status(400).json({ success: false, message: 'Account code and name are required' });
    }

    let doc;
    if (req.params.id) {
      if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid account ID' });
      doc = await GlAccount.findOneAndUpdate({ _id: req.params.id, ...ownerScope(ctx) }, { $set: data }, { new: true });
      if (!doc) return res.status(404).json({ success: false, message: 'Account not found' });
      await logErpAudit({ ctx, req, module: 'gl', entity: 'gl_account', entityId: doc._id, entryNo: doc.code, action: 'update', label: `${doc.code} · ${doc.name}` });
    } else {
      doc = await GlAccount.create({ ...ownerScope(ctx), ...data, createdBy: actor(req) });
      await logErpAudit({ ctx, req, module: 'gl', entity: 'gl_account', entityId: doc._id, entryNo: doc.code, action: 'create', label: `${doc.code} · ${doc.name}` });
    }
    return res.json({ success: true, message: 'G/L account saved', account: doc });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, message: 'An account with this code already exists' });
    return sendError(res, err, 'save G/L account');
  }
};

exports.deleteAccount = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid account ID' });
    const acc = await GlAccount.findOne({ _id: req.params.id, ...ownerScope(ctx) });
    if (!acc) return res.status(404).json({ success: false, message: 'Account not found' });
    if (acc.isSystem) {
      return res.status(400).json({ success: false, message: 'System default G/L accounts cannot be deleted' });
    }
    const used = await GlJournalEntry.exists({ ...ownerScope(ctx), 'lines.account': acc._id });
    if (used) {
      acc.isActive = false;
      await acc.save();
      await logErpAudit({ ctx, req, module: 'gl', entity: 'gl_account', entityId: acc._id, entryNo: acc.code, action: 'delete', label: `${acc.code} · ${acc.name} (marked inactive)` });
      return res.json({ success: true, message: `${acc.name} has journal entries — marked inactive instead` });
    }
    await acc.deleteOne();
    await logErpAudit({ ctx, req, module: 'gl', entity: 'gl_account', entityId: acc._id, entryNo: acc.code, action: 'delete', label: `${acc.code} · ${acc.name}` });
    return res.json({ success: true, message: 'G/L account deleted' });
  } catch (err) {
    return sendError(res, err, 'delete G/L account');
  }
};

exports.getAccountLedger = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { accountId, from, to, voucherType, source, costCentreId } = req.query;
    const fromDate = parseDay(from);
    const toDate = parseDay(to, true);

    const { accounts, postings } = await loadLedgerDataset(ctx, req);
    let targetAccount = null;
    if (accountId && isId(accountId)) {
      targetAccount = accounts.find((a) => String(a._id) === String(accountId)) || null;
      if (!targetAccount) return res.status(404).json({ success: false, message: 'Account not found' });
    }

    let openingSigned = 0;
    if (targetAccount) {
      const ob = r2(targetAccount.openingBalance || 0);
      openingSigned = targetAccount.openingType === 'Cr' ? -ob : ob;
    } else {
      for (const a of accounts) {
        const ob = r2(a.openingBalance || 0);
        openingSigned = r2(openingSigned + (a.openingType === 'Cr' ? -ob : ob));
      }
    }

    const filtered = postings.filter((p) => {
      if (targetAccount && p.accountId !== String(targetAccount._id)) return false;
      if (voucherType && voucherType !== 'all' && p.voucherType !== voucherType) return false;
      if (source && source !== 'all' && p.source !== source) return false;
      if (costCentreId && p.costCentre?.id !== costCentreId) return false;
      return true;
    });

    const entries = [];
    let totalDebit = 0;
    let totalCredit = 0;

    for (const p of filtered) {
      if (toDate && p.date > toDate) continue;
      if (fromDate && p.date < fromDate) {
        openingSigned = r2(openingSigned + p.debit - p.credit);
        continue;
      }
      totalDebit = r2(totalDebit + p.debit);
      totalCredit = r2(totalCredit + p.credit);
      entries.push(p);
    }

    let running = openingSigned;
    const ledger = entries.map((e) => {
      running = r2(running + e.debit - e.credit);
      return {
        ...e,
        runningBalance: Math.abs(running),
        runningType: running >= 0 ? 'Dr' : 'Cr',
      };
    });

    return res.json({
      success: true,
      account: targetAccount,
      openingBalance: Math.abs(openingSigned),
      openingType: openingSigned >= 0 ? 'Dr' : 'Cr',
      closingBalance: Math.abs(running),
      closingType: running >= 0 ? 'Dr' : 'Cr',
      totals: { debit: totalDebit, credit: totalCredit },
      ledger,
    });
  } catch (err) {
    return sendError(res, err, 'load account ledger');
  }
};

exports.listJournals = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { voucherType, status } = req.query;
    const filter = { ...ownerScope(ctx) };
    if (voucherType && voucherType !== 'all') filter.voucherType = voucherType;
    if (status && status !== 'all') filter.status = status;

    const journals = await GlJournalEntry.find(filter).sort({ date: -1, createdAt: -1 }).limit(200).lean();
    return res.json({ success: true, journals });
  } catch (err) {
    return sendError(res, err, 'load journal vouchers');
  }
};

exports.createJournal = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const b = req.body || {};
    const rawLines = Array.isArray(b.lines) ? b.lines : [];
    if (rawLines.length < 2) {
      return res.status(400).json({ success: false, message: 'At least 2 lines (Debit & Credit) are required' });
    }

    const accounts = await ensureSeededAccounts(ctx, req);
    const accMap = new Map(accounts.map((a) => [String(a._id), a]));

    const lines = [];
    let totalDebit = 0;
    let totalCredit = 0;

    for (const ln of rawLines) {
      const acc = accMap.get(String(ln.account));
      if (!acc) return res.status(400).json({ success: false, message: 'Invalid G/L account in journal line' });
      const debit = r2(Math.max(0, num(ln.debit)));
      const credit = r2(Math.max(0, num(ln.credit)));
      if (debit === 0 && credit === 0) continue;
      if (debit > 0 && credit > 0) {
        return res.status(400).json({ success: false, message: 'A single line cannot have both Debit and Credit' });
      }
      totalDebit = r2(totalDebit + debit);
      totalCredit = r2(totalCredit + credit);
      lines.push({
        account: acc._id,
        accountCode: acc.code,
        accountName: acc.name,
        debit,
        credit,
        partyName: s(ln.partyName),
        note: s(ln.note),
      });
    }

    if (lines.length < 2 || totalDebit <= 0) {
      return res.status(400).json({ success: false, message: 'Enter valid Debit and Credit amounts' });
    }
    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      return res.status(400).json({
        success: false,
        message: `Journal is unbalanced: Debit (${totalDebit}) ≠ Credit (${totalCredit})`,
      });
    }

    const voucherNo = await nextCode(ctx, 'journal', 'JV');
    const doc = await GlJournalEntry.create({
      ...ownerScope(ctx),
      voucherNo,
      voucherType: ['journal', 'contra', 'payment', 'receipt', 'purchase', 'sales', 'debit_note', 'credit_note'].includes(b.voucherType)
        ? b.voucherType
        : 'journal',
      date: b.date ? new Date(b.date) : new Date(),
      refNo: s(b.refNo),
      narration: s(b.narration),
      costCentre: b.costCentre?.id
        ? {
            id: s(b.costCentre.id),
            code: s(b.costCentre.code),
            name: s(b.costCentre.name),
            kind: s(b.costCentre.kind),
          }
        : undefined,
      lines,
      totalDebit,
      totalCredit,
      status: 'posted',
      createdBy: actor(req),
    });

    await logErpAudit({
      ctx,
      req,
      module: 'gl',
      entity: 'journal_voucher',
      entityId: doc._id,
      entryNo: doc.voucherNo,
      action: 'create',
      label: `${doc.voucherNo} · ₹${doc.totalDebit}`,
      details: { voucherType: doc.voucherType, totalDebit: doc.totalDebit, narration: doc.narration },
    });

    return res.status(201).json({ success: true, message: `Voucher ${voucherNo} posted`, journal: doc });
  } catch (err) {
    return sendError(res, err, 'create journal voucher');
  }
};

exports.cancelJournal = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid voucher ID' });
    const doc = await GlJournalEntry.findOneAndUpdate(
      { _id: req.params.id, ...ownerScope(ctx), status: 'posted' },
      { $set: { status: 'cancelled' } },
      { new: true }
    );
    if (!doc) return res.status(404).json({ success: false, message: 'Voucher not found or already cancelled' });
    await logErpAudit({
      ctx,
      req,
      module: 'gl',
      entity: 'journal_voucher',
      entityId: doc._id,
      entryNo: doc.voucherNo,
      action: 'cancel',
      label: `${doc.voucherNo} · ₹${doc.totalDebit}`,
    });
    return res.json({ success: true, message: `Voucher ${doc.voucherNo} cancelled`, journal: doc });
  } catch (err) {
    return sendError(res, err, 'cancel journal voucher');
  }
};

exports.trialBalance = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { from, to } = req.query;
    const fromDate = parseDay(from);
    const toDate = parseDay(to, true);

    const { accounts, postings } = await loadLedgerDataset(ctx, req);
    const rows = summarizeAccounts(accounts, postings, { fromDate, toDate });

    let totalDebit = 0;
    let totalCredit = 0;
    const byGroup = { asset: 0, liability: 0, equity: 0, income: 0, expense: 0 };

    for (const r of rows) {
      if (r.closingType === 'Dr') totalDebit = r2(totalDebit + r.closingBalance);
      else totalCredit = r2(totalCredit + r.closingBalance);

      if (r.group === 'asset' || r.group === 'expense') {
        byGroup[r.group] = r2(byGroup[r.group] + r.closingSigned);
      } else {
        byGroup[r.group] = r2(byGroup[r.group] - r.closingSigned);
      }
    }

    const netProfit = r2(byGroup.income - byGroup.expense);

    return res.json({
      success: true,
      rows,
      totals: {
        debit: totalDebit,
        credit: totalCredit,
        difference: r2(totalDebit - totalCredit),
      },
      summary: {
        assets: byGroup.asset,
        liabilities: byGroup.liability,
        equity: byGroup.equity,
        income: byGroup.income,
        expenses: byGroup.expense,
        netProfit,
      },
    });
  } catch (err) {
    return sendError(res, err, 'compute trial balance');
  }
};

exports.balanceSheet = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const toDate = parseDay(req.query.asOf, true);
    const { accounts, postings } = await loadLedgerDataset(ctx, req);
    const rows = summarizeAccounts(accounts, postings, { toDate });

    const assets = [];
    const liabilities = [];
    const equity = [];
    let incomeTotal = 0;
    let expenseTotal = 0;

    for (const r of rows) {
      if (r.group === 'asset') {
        assets.push({ ...r, amount: r2(r.closingSigned) });
      } else if (r.group === 'liability') {
        liabilities.push({ ...r, amount: r2(-r.closingSigned) });
      } else if (r.group === 'equity') {
        equity.push({ ...r, amount: r2(-r.closingSigned) });
      } else if (r.group === 'income') {
        incomeTotal = r2(incomeTotal - r.closingSigned);
      } else if (r.group === 'expense') {
        expenseTotal = r2(expenseTotal + r.closingSigned);
      }
    }

    const netProfit = r2(incomeTotal - expenseTotal);
    const totalAssets = r2(assets.reduce((t, a) => t + a.amount, 0));
    const totalLiabilities = r2(liabilities.reduce((t, l) => t + l.amount, 0));
    const totalEquity = r2(equity.reduce((t, e) => t + e.amount, 0) + netProfit);
    const totalLiabilitiesAndEquity = r2(totalLiabilities + totalEquity);

    return res.json({
      success: true,
      asOf: req.query.asOf || null,
      assets,
      liabilities,
      equity,
      netProfit,
      totals: {
        assets: totalAssets,
        liabilities: totalLiabilities,
        equity: totalEquity,
        liabilitiesAndEquity: totalLiabilitiesAndEquity,
        difference: r2(totalAssets - totalLiabilitiesAndEquity),
      },
    });
  } catch (err) {
    return sendError(res, err, 'compute balance sheet');
  }
};

exports.listAuditLogs = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query, 40);
    const filter = { ...ownerScope(ctx) };
    if (req.query.module) filter.module = req.query.module;
    if (req.query.action) filter.action = req.query.action;
    if (req.query.search && String(req.query.search).trim()) {
      const rx = new RegExp(String(req.query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ entryNo: rx }, { label: rx }, { entity: rx }, { 'actor.name': rx }];
    }

    const [rows, total] = await Promise.all([
      ErpAuditLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      ErpAuditLog.countDocuments(filter),
    ]);

    return res.json({ success: true, rows, pagination: paging(page, limit, total) });
  } catch (err) {
    return sendError(res, err, 'load ERP audit logs');
  }
};

// ── Tax Master (linked to G/L) ────────────────────────────────────────────────
exports.listTaxes = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const taxes = await TaxMaster.find(ownerScope(ctx)).sort({ name: 1 }).lean();
    return res.json({ success: true, taxes });
  } catch (err) {
    return sendError(res, err, 'load tax master');
  }
};

exports.saveTax = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const b = req.body || {};
    const name = s(b.name);
    if (!name) return res.status(400).json({ success: false, message: 'Tax name is required' });

    let glAccount = null;
    let glName = s(b.glName);
    if (isId(b.glAccount)) {
      const ga = await GlAccount.findById(b.glAccount).select('code name').lean();
      if (ga) {
        glAccount = ga._id;
        glName = `${ga.code} · ${ga.name}`;
      }
    }

    const data = {
      name,
      taxType: ['gst', 'tds', 'tcs', 'cess', 'other'].includes(b.taxType) ? b.taxType : 'gst',
      rate: r2(Math.max(0, num(b.rate))),
      dependedOn: s(b.dependedOn),
      glAccount,
      glName,
      isActive: b.isActive !== false,
      approvedBy: s(b.approvedBy) || req.erpUser?.name || '',
    };

    let doc;
    if (req.params.id) {
      if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid tax ID' });
      doc = await TaxMaster.findOneAndUpdate({ _id: req.params.id, ...ownerScope(ctx) }, { $set: data }, { new: true });
      if (!doc) return res.status(404).json({ success: false, message: 'Tax not found' });
      await logErpAudit({ ctx, req, module: 'gl', entity: 'tax_master', entityId: doc._id, entryNo: doc.name, action: 'update', label: `${doc.name} (${doc.rate}%)` });
    } else {
      doc = await TaxMaster.create({ ...ownerScope(ctx), ...data, createdBy: actor(req) });
      await logErpAudit({ ctx, req, module: 'gl', entity: 'tax_master', entityId: doc._id, entryNo: doc.name, action: 'create', label: `${doc.name} (${doc.rate}%)` });
    }
    return res.json({ success: true, message: 'Tax saved', tax: doc });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, message: 'Tax name already exists' });
    return sendError(res, err, 'save tax');
  }
};

exports.deleteTax = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid tax ID' });
    const doc = await TaxMaster.findOneAndDelete({ _id: req.params.id, ...ownerScope(ctx) });
    if (!doc) return res.status(404).json({ success: false, message: 'Tax not found' });
    await logErpAudit({ ctx, req, module: 'gl', entity: 'tax_master', entityId: doc._id, entryNo: doc.name, action: 'delete', label: doc.name });
    return res.json({ success: true, message: 'Tax deleted' });
  } catch (err) {
    return sendError(res, err, 'delete tax');
  }
};

// ── Bank Reconciliation ──────────────────────────────────────────────────────
exports.bankReconciliation = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { accountId } = req.query;
    const scope = ownerScope(ctx);
    const accounts = await BankAccount.find({ ...scope, isActive: true }).sort({ name: 1 }).lean();
    const selected = (accountId && isId(accountId)) ? accounts.find((a) => String(a._id) === String(accountId)) : accounts[0];
    if (!selected) return res.json({ success: true, accounts: [], account: null, rows: [], summary: {} });

    const [entries, payments] = await Promise.all([
      BankEntry.find({ ...scope, account: selected._id, status: 'posted' }).sort({ date: -1 }).lean(),
      VendorPayment.find({ ...scope, bankAccount: selected._id, status: 'posted' }).sort({ date: -1 }).lean(),
    ]);

    const rows = [
      ...entries.map((e) => ({
        kind: 'entry',
        _id: e._id,
        date: e.date || e.createdAt,
        ref: e.reference || `BNK-${String(e._id).slice(-5).toUpperCase()}`,
        party: e.party || e.category,
        notes: e.notes || '',
        debit: e.direction === 'in' ? e.amount : 0,
        credit: e.direction === 'out' ? e.amount : 0,
        reconciled: !!e.reconciled,
        reconciledDate: e.reconciledDate || null,
      })),
      ...payments.map((p) => ({
        kind: 'payment',
        _id: p._id,
        date: p.date || p.createdAt,
        ref: p.paymentCode,
        party: p.vendorName,
        notes: p.reference || p.mode,
        debit: 0,
        credit: p.amount,
        reconciled: !!p.reconciled,
        reconciledDate: p.reconciledDate || null,
      })),
    ].sort((a, b) => new Date(b.date) - new Date(a.date));

    const opening = r2(selected.openingBalance || 0);
    const bookBalance = r2(opening + rows.reduce((t, r) => t + r.debit - r.credit, 0));
    const reconciledBalance = r2(opening + rows.filter((r) => r.reconciled).reduce((t, r) => t + r.debit - r.credit, 0));

    return res.json({
      success: true,
      accounts,
      account: selected,
      rows,
      summary: {
        opening,
        bookBalance,
        reconciledBalance,
        unreconciledDiff: r2(bookBalance - reconciledBalance),
        unreconciledCount: rows.filter((r) => !r.reconciled).length,
      },
    });
  } catch (err) {
    return sendError(res, err, 'load bank reconciliation');
  }
};

exports.toggleReconcile = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { kind, id, reconciled, reconciledDate } = req.body || {};
    if (!isId(id)) return res.status(400).json({ success: false, message: 'Invalid transaction ID' });
    const Model = kind === 'payment' ? VendorPayment : BankEntry;
    const doc = await Model.findOneAndUpdate(
      { _id: id, ...ownerScope(ctx) },
      { $set: { reconciled: !!reconciled, reconciledDate: reconciled ? (parseDay(reconciledDate) || new Date()) : null } },
      { new: true }
    );
    if (!doc) return res.status(404).json({ success: false, message: 'Transaction not found' });
    return res.json({ success: true, message: reconciled ? 'Marked reconciled' : 'Marked unreconciled' });
  } catch (err) {
    return sendError(res, err, 'update reconciliation');
  }
};
