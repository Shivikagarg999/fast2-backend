const mongoose = require('mongoose');
const Shop = require('../../models/shop');
const Seller = require('../../models/seller');
const Product = require('../../models/product');
const ShopBill = require('../../models/shopBill');
const ShopPurchase = require('../../models/shopPurchase');
const ShopExpense = require('../../models/shopExpense');
const ShopBillingProfile = require('../../models/shopBillingProfile');
const ShopCounter = require('../../models/shopCounter');
const { SHOP_EXPENSE_CATEGORIES } = require('../../models/shopExpense');
const { computeBillTotals, paymentStatusFor, round2 } = require('../../utils/shopBillingCalc');
const { adjustStockWithLog } = require('../../utils/erpHooks');
const { logErpAudit } = require('../../utils/erpAudit');
const { ownerCtx } = require('./procurement/context');

const PAYMENT_MODES = ['cash', 'upi', 'card', 'bank_transfer', 'other'];
const IST_OFFSET = '+05:30';

// Sellers always work on their own shop; admins must say which shop they're looking at.
async function resolveShop(req) {
  if (req.erpUser.role === 'seller') {
    if (!req.erpUser.shopId) return { error: 'No shop is linked to your seller account', status: 400 };
    return { shopId: new mongoose.Types.ObjectId(String(req.erpUser.shopId)), sellerId: req.erpUser.sellerId };
  }
  const shopId = req.query.shopId || req.body?.shopId;
  if (!shopId || !mongoose.Types.ObjectId.isValid(shopId)) {
    return { error: 'Select a shop to manage its billing', status: 400 };
  }
  const shop = await Shop.findById(shopId).select('seller');
  if (!shop) return { error: 'Shop not found', status: 404 };
  return { shopId: shop._id, sellerId: shop.seller };
}

function actor(req) {
  return { role: req.erpUser.role, id: req.erpUser.id, name: req.erpUser.name };
}

function parseDateRange(query) {
  const now = new Date();
  const todayIst = new Date(now.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const monthStart = `${todayIst.slice(0, 7)}-01`;
  const from = /^\d{4}-\d{2}-\d{2}$/.test(query.from || '') ? query.from : monthStart;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(query.to || '') ? query.to : todayIst;
  return {
    from,
    to,
    start: new Date(`${from}T00:00:00${IST_OFFSET}`),
    end: new Date(`${to}T23:59:59.999${IST_OFFSET}`),
  };
}

function parsePaging(query, defaultLimit = 20) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Linked catalog products must belong to this shop.
async function validateLinkedProducts(items, shopId, sellerId) {
  const ids = [...new Set(items.filter((i) => i.product).map((i) => String(i.product)))];
  if (ids.length === 0) return null;
  const owned = await Product.find({
    _id: { $in: ids },
    $or: [{ shop: shopId }, ...(sellerId ? [{ seller: sellerId }] : [])],
  }).select('_id');
  const ownedSet = new Set(owned.map((p) => String(p._id)));
  const foreign = ids.filter((id) => !ownedSet.has(id));
  return foreign.length > 0 ? 'Some items are not products of this shop' : null;
}

async function getProfileWithDefaults(shopId) {
  const [profile, shop] = await Promise.all([
    ShopBillingProfile.findOne({ shop: shopId }).lean(),
    Shop.findById(shopId).select('shopName contactPhone contactEmail address logo seller').lean(),
  ]);
  if (profile) return { ...profile, isSaved: true };

  const seller = shop?.seller ? await Seller.findById(shop.seller).select('gstNumber businessName phone email').lean() : null;
  const addr = shop?.address || {};
  return {
    shop: shopId,
    businessName: shop?.shopName || seller?.businessName || '',
    address: [addr.street, addr.city, addr.state, addr.pincode].filter(Boolean).join(', '),
    phone: shop?.contactPhone || seller?.phone || '',
    email: shop?.contactEmail || seller?.email || '',
    gstin: seller?.gstNumber || '',
    stateName: addr.state || '',
    logoUrl: shop?.logo?.url || '',
    invoicePrefix: 'INV',
    pricesIncludeTax: true,
    footerNote: 'Thank you for shopping with us!',
    terms: '',
    isSaved: false,
  };
}

function normalizeInitialPayment(body, grandTotal) {
  const mode = PAYMENT_MODES.includes(body.paymentMode) ? body.paymentMode : 'cash';
  const raw = body.amountPaid === undefined || body.amountPaid === '' ? grandTotal : Number(body.amountPaid);
  const amount = round2(Math.min(Math.max(0, Number(raw) || 0), grandTotal));
  return { amount, mode };
}

// ─────────────────────────────────────────────────────────────────────────
// Invoice profile
// ─────────────────────────────────────────────────────────────────────────

exports.getProfile = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });
    const profile = await getProfileWithDefaults(ctx.shopId);
    return res.json({ success: true, profile });
  } catch (err) {
    console.error('ERP shopBilling getProfile error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load invoice settings', error: err.message });
  }
};

exports.updateProfile = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });

    const fields = ['businessName', 'address', 'phone', 'email', 'gstin', 'stateName', 'logoUrl', 'invoicePrefix', 'footerNote', 'terms'];
    const update = {};
    fields.forEach((f) => {
      if (req.body[f] !== undefined) update[f] = String(req.body[f]).trim();
    });
    if (update.invoicePrefix !== undefined) {
      update.invoicePrefix = update.invoicePrefix.replace(/[^A-Za-z0-9/-]/g, '').slice(0, 12) || 'INV';
    }
    if (update.gstin) update.gstin = update.gstin.toUpperCase();
    if (req.body.pricesIncludeTax !== undefined) update.pricesIncludeTax = !!req.body.pricesIncludeTax;

    const profile = await ShopBillingProfile.findOneAndUpdate(
      { shop: ctx.shopId },
      { $set: update, $setOnInsert: { shop: ctx.shopId } },
      { new: true, upsert: true, runValidators: true }
    ).lean();

    return res.json({ success: true, message: 'Invoice settings saved', profile: { ...profile, isSaved: true } });
  } catch (err) {
    console.error('ERP shopBilling updateProfile error:', err);
    return res.status(500).json({ success: false, message: 'Failed to save invoice settings', error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Bills (counter / offline sales)
// ─────────────────────────────────────────────────────────────────────────

exports.getBills = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });

    const { search, status, paymentStatus, from, to } = req.query;
    const filter = { shop: ctx.shopId };
    if (status && ['active', 'cancelled'].includes(status)) filter.status = status;
    if (paymentStatus && ['paid', 'partial', 'unpaid'].includes(paymentStatus)) filter.paymentStatus = paymentStatus;
    if (from || to) {
      const range = parseDateRange({ from, to });
      filter.billDate = {};
      if (from) filter.billDate.$gte = range.start;
      if (to) filter.billDate.$lte = range.end;
    }
    if (search && String(search).trim()) {
      const regex = new RegExp(escapeRegex(String(search).trim()), 'i');
      filter.$or = [{ billNumber: regex }, { 'customer.name': regex }, { 'customer.phone': regex }];
    }

    const { page, limit, skip } = parsePaging(req.query);
    const [bills, total] = await Promise.all([
      ShopBill.find(filter)
        .select('billNumber billDate customer grandTotal amountPaid balance paymentStatus status items')
        .sort({ billDate: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      ShopBill.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      bills: bills.map(({ items, ...b }) => ({ ...b, itemCount: items?.length || 0 })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    });
  } catch (err) {
    console.error('ERP shopBilling getBills error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load bills', error: err.message });
  }
};

exports.createBill = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });

    const body = req.body || {};
    const pricesIncludeTax = body.pricesIncludeTax !== undefined ? !!body.pricesIncludeTax : true;
    const interState = !!body.interState;
    const { items, errors, totals } = computeBillTotals(Array.isArray(body.items) ? body.items : [], {
      pricesIncludeTax,
      interState,
    });
    if (errors.length > 0) return res.status(400).json({ success: false, message: errors[0], errors });

    const productError = await validateLinkedProducts(items, ctx.shopId, ctx.sellerId);
    if (productError) return res.status(400).json({ success: false, message: productError });

    const profile = await getProfileWithDefaults(ctx.shopId);
    const seq = await ShopCounter.next(ctx.shopId, 'bill');
    const billNumber = `${profile.invoicePrefix || 'INV'}-${String(seq).padStart(5, '0')}`;

    const payment = normalizeInitialPayment(body, totals.grandTotal);
    const todayIst = parseDateRange({}).to;
    const billDate =
      /^\d{4}-\d{2}-\d{2}$/.test(body.billDate || '') && body.billDate !== todayIst
        ? new Date(`${body.billDate}T12:00:00${IST_OFFSET}`)
        : new Date();

    const customer = body.customer || {};
    const bill = await ShopBill.create({
      shop: ctx.shopId,
      seller: ctx.sellerId || null,
      billNumber,
      billDate,
      customer: {
        name: String(customer.name || '').trim() || 'Walk-in Customer',
        phone: String(customer.phone || '').trim(),
        address: String(customer.address || '').trim(),
        gstin: String(customer.gstin || '').trim().toUpperCase(),
      },
      items,
      pricesIncludeTax,
      interState,
      ...totals,
      amountPaid: payment.amount,
      balance: round2(totals.grandTotal - payment.amount),
      paymentStatus: paymentStatusFor(totals.grandTotal, payment.amount),
      payments: payment.amount > 0 ? [{ amount: payment.amount, mode: payment.mode, date: new Date(), note: 'At billing' }] : [],
      notes: String(body.notes || ''),
      createdBy: actor(req),
    });

    for (const item of items) {
      if (item.product) {
        await adjustStockWithLog({
          productId: item.product,
          delta: -item.quantity,
          changeType: 'pos_sale',
          changeReason: `Counter sale ${billNumber}`,
          changedBy: actor(req),
        });
      }
    }

    await logErpAudit({ ctx: ownerCtx(req), req, module: 'billing', entity: 'shop_bill', entityId: bill._id, entryNo: billNumber, action: 'create', label: `${billNumber} · ₹${bill.grandTotal}` });
    return res.status(201).json({ success: true, message: `Bill ${billNumber} created`, bill });
  } catch (err) {
    console.error('ERP shopBilling createBill error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create bill', error: err.message });
  }
};

exports.getBillDetail = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid bill ID' });
    }

    const [bill, profile] = await Promise.all([
      ShopBill.findOne({ _id: req.params.id, shop: ctx.shopId }).lean(),
      getProfileWithDefaults(ctx.shopId),
    ]);
    if (!bill) return res.status(404).json({ success: false, message: 'Bill not found' });

    return res.json({ success: true, bill, profile });
  } catch (err) {
    console.error('ERP shopBilling getBillDetail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load bill', error: err.message });
  }
};

async function recordPayment(Model, req, res, label) {
  const ctx = await resolveShop(req);
  if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ success: false, message: `Invalid ${label} ID` });
  }

  const doc = await Model.findOne({ _id: req.params.id, shop: ctx.shopId });
  if (!doc) return res.status(404).json({ success: false, message: `${label} not found` });
  if (doc.status === 'cancelled') {
    return res.status(400).json({ success: false, message: `Cannot record payment on a cancelled ${label.toLowerCase()}` });
  }

  const amount = round2(Number(req.body?.amount));
  if (!(amount > 0)) return res.status(400).json({ success: false, message: 'Enter a valid amount' });
  if (amount > round2(doc.balance) + 0.001) {
    return res.status(400).json({ success: false, message: `Amount exceeds the balance of ₹${doc.balance}` });
  }

  const mode = PAYMENT_MODES.includes(req.body?.mode) ? req.body.mode : 'cash';
  doc.payments.push({ amount, mode, date: new Date(), note: String(req.body?.note || '') });
  doc.amountPaid = round2(doc.amountPaid + amount);
  doc.balance = round2(doc.grandTotal - doc.amountPaid);
  doc.paymentStatus = paymentStatusFor(doc.grandTotal, doc.amountPaid);
  await doc.save();

  return res.json({ success: true, message: 'Payment recorded', [label.toLowerCase()]: doc });
}

exports.addBillPayment = async (req, res) => {
  try {
    return await recordPayment(ShopBill, req, res, 'Bill');
  } catch (err) {
    console.error('ERP shopBilling addBillPayment error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record payment', error: err.message });
  }
};

exports.cancelBill = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid bill ID' });
    }

    const bill = await ShopBill.findOne({ _id: req.params.id, shop: ctx.shopId });
    if (!bill) return res.status(404).json({ success: false, message: 'Bill not found' });
    if (bill.status === 'cancelled') return res.status(400).json({ success: false, message: 'Bill is already cancelled' });

    bill.status = 'cancelled';
    bill.cancelReason = String(req.body?.reason || '').trim();
    bill.cancelledAt = new Date();
    await bill.save();

    for (const item of bill.items) {
      if (item.product) {
        await adjustStockWithLog({
          productId: item.product,
          delta: item.quantity,
          changeType: 'pos_cancelled',
          changeReason: `Bill ${bill.billNumber} cancelled`,
          changedBy: actor(req),
        });
      }
    }

    await logErpAudit({ ctx: ownerCtx(req), req, module: 'billing', entity: 'shop_bill', entityId: bill._id, entryNo: bill.billNumber, action: 'cancel', label: `${bill.billNumber} · ₹${bill.grandTotal}` });
    return res.json({ success: true, message: `Bill ${bill.billNumber} cancelled and stock restored`, bill });
  } catch (err) {
    console.error('ERP shopBilling cancelBill error:', err);
    return res.status(500).json({ success: false, message: 'Failed to cancel bill', error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Purchases (stock bought from suppliers)
// ─────────────────────────────────────────────────────────────────────────

exports.getPurchases = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });

    const { search, paymentStatus, from, to } = req.query;
    const filter = { shop: ctx.shopId };
    if (paymentStatus && ['paid', 'partial', 'unpaid'].includes(paymentStatus)) filter.paymentStatus = paymentStatus;
    if (from || to) {
      const range = parseDateRange({ from, to });
      filter.purchaseDate = {};
      if (from) filter.purchaseDate.$gte = range.start;
      if (to) filter.purchaseDate.$lte = range.end;
    }
    if (search && String(search).trim()) {
      const regex = new RegExp(escapeRegex(String(search).trim()), 'i');
      filter.$or = [{ purchaseNumber: regex }, { supplierInvoiceNumber: regex }, { 'supplier.name': regex }];
    }

    const { page, limit, skip } = parsePaging(req.query);
    const [purchases, total] = await Promise.all([
      ShopPurchase.find(filter).sort({ purchaseDate: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      ShopPurchase.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      purchases,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    });
  } catch (err) {
    console.error('ERP shopBilling getPurchases error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load purchases', error: err.message });
  }
};

exports.createPurchase = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });

    const body = req.body || {};
    const supplierName = String(body.supplier?.name || '').trim();
    if (!supplierName) return res.status(400).json({ success: false, message: 'Supplier name is required' });

    const pricesIncludeTax = !!body.pricesIncludeTax;
    const interState = !!body.interState;
    const { items, errors, totals } = computeBillTotals(Array.isArray(body.items) ? body.items : [], {
      pricesIncludeTax,
      interState,
    });
    if (errors.length > 0) return res.status(400).json({ success: false, message: errors[0], errors });

    const productError = await validateLinkedProducts(items, ctx.shopId, ctx.sellerId);
    if (productError) return res.status(400).json({ success: false, message: productError });

    const seq = await ShopCounter.next(ctx.shopId, 'purchase');
    const purchaseNumber = `PUR-${String(seq).padStart(5, '0')}`;
    const payment = normalizeInitialPayment({ ...body, amountPaid: body.amountPaid ?? 0 }, totals.grandTotal);
    const stockUpdated = body.updateStock !== false;
    const purchaseDate = /^\d{4}-\d{2}-\d{2}$/.test(body.purchaseDate || '')
      ? new Date(`${body.purchaseDate}T12:00:00${IST_OFFSET}`)
      : new Date();

    const purchase = await ShopPurchase.create({
      shop: ctx.shopId,
      seller: ctx.sellerId || null,
      purchaseNumber,
      supplierInvoiceNumber: String(body.supplierInvoiceNumber || '').trim(),
      purchaseDate,
      supplier: {
        name: supplierName,
        phone: String(body.supplier?.phone || '').trim(),
        address: String(body.supplier?.address || '').trim(),
        gstin: String(body.supplier?.gstin || '').trim().toUpperCase(),
      },
      items,
      pricesIncludeTax,
      interState,
      ...totals,
      amountPaid: payment.amount,
      balance: round2(totals.grandTotal - payment.amount),
      paymentStatus: paymentStatusFor(totals.grandTotal, payment.amount),
      payments: payment.amount > 0 ? [{ amount: payment.amount, mode: payment.mode, date: new Date(), note: 'At purchase' }] : [],
      stockUpdated,
      notes: String(body.notes || ''),
      createdBy: actor(req),
    });

    if (stockUpdated) {
      for (const item of items) {
        if (item.product) {
          await adjustStockWithLog({
            productId: item.product,
            delta: item.quantity,
            changeType: 'purchase',
            changeReason: `Purchase ${purchaseNumber} from ${supplierName}`,
            changedBy: actor(req),
          });
        }
      }
    }

    await logErpAudit({ ctx: ownerCtx(req), req, module: 'billing', entity: 'shop_purchase', entityId: purchase._id, entryNo: purchaseNumber, action: 'create', label: `${purchaseNumber} · ₹${purchase.grandTotal}` });
    return res.status(201).json({ success: true, message: `Purchase ${purchaseNumber} recorded`, purchase });
  } catch (err) {
    console.error('ERP shopBilling createPurchase error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record purchase', error: err.message });
  }
};

exports.getPurchaseDetail = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid purchase ID' });
    }
    const purchase = await ShopPurchase.findOne({ _id: req.params.id, shop: ctx.shopId }).lean();
    if (!purchase) return res.status(404).json({ success: false, message: 'Purchase not found' });
    return res.json({ success: true, purchase });
  } catch (err) {
    console.error('ERP shopBilling getPurchaseDetail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load purchase', error: err.message });
  }
};

exports.addPurchasePayment = async (req, res) => {
  try {
    return await recordPayment(ShopPurchase, req, res, 'Purchase');
  } catch (err) {
    console.error('ERP shopBilling addPurchasePayment error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record payment', error: err.message });
  }
};

exports.deletePurchase = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid purchase ID' });
    }

    const purchase = await ShopPurchase.findOneAndDelete({ _id: req.params.id, shop: ctx.shopId });
    if (!purchase) return res.status(404).json({ success: false, message: 'Purchase not found' });

    if (purchase.stockUpdated) {
      for (const item of purchase.items) {
        if (item.product) {
          await adjustStockWithLog({
            productId: item.product,
            delta: -item.quantity,
            changeType: 'purchase_deleted',
            changeReason: `Purchase ${purchase.purchaseNumber} deleted`,
            changedBy: actor(req),
          });
        }
      }
    }

    await logErpAudit({ ctx: ownerCtx(req), req, module: 'billing', entity: 'shop_purchase', entityId: purchase._id, entryNo: purchase.purchaseNumber, action: 'delete', label: `${purchase.purchaseNumber} · ₹${purchase.grandTotal}` });
    return res.json({ success: true, message: `Purchase ${purchase.purchaseNumber} deleted` });
  } catch (err) {
    console.error('ERP shopBilling deletePurchase error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete purchase', error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Expenses
// ─────────────────────────────────────────────────────────────────────────

function sanitizeExpense(body) {
  const amount = round2(Number(body.amount));
  const description = String(body.description || '').trim();
  if (!description) return { error: 'Description is required' };
  if (!(amount > 0)) return { error: 'Amount must be greater than 0' };
  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? new Date(`${body.date}T12:00:00${IST_OFFSET}`) : new Date();
  return {
    data: {
      date,
      category: SHOP_EXPENSE_CATEGORIES.includes(body.category) ? body.category : 'misc',
      description,
      amount,
      paymentMode: PAYMENT_MODES.includes(body.paymentMode) ? body.paymentMode : 'cash',
      reference: String(body.reference || '').trim(),
    },
  };
}

exports.getExpenses = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });

    const { category, from, to, search } = req.query;
    const filter = { shop: ctx.shopId };
    if (category && SHOP_EXPENSE_CATEGORIES.includes(category)) filter.category = category;
    if (from || to) {
      const range = parseDateRange({ from, to });
      filter.date = {};
      if (from) filter.date.$gte = range.start;
      if (to) filter.date.$lte = range.end;
    }
    if (search && String(search).trim()) {
      const regex = new RegExp(escapeRegex(String(search).trim()), 'i');
      filter.$or = [{ description: regex }, { reference: regex }];
    }

    const { page, limit, skip } = parsePaging(req.query);
    const [expenses, total, totalsAgg] = await Promise.all([
      ShopExpense.find(filter).sort({ date: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      ShopExpense.countDocuments(filter),
      ShopExpense.aggregate([
        { $match: filter },
        { $group: { _id: '$category', amount: { $sum: '$amount' }, count: { $sum: 1 } } },
        { $sort: { amount: -1 } },
      ]),
    ]);

    return res.json({
      success: true,
      expenses,
      byCategory: totalsAgg.map((c) => ({ category: c._id, amount: round2(c.amount), count: c.count })),
      totalAmount: round2(totalsAgg.reduce((s, c) => s + c.amount, 0)),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    });
  } catch (err) {
    console.error('ERP shopBilling getExpenses error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load expenses', error: err.message });
  }
};

exports.createExpense = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });

    const { data, error } = sanitizeExpense(req.body || {});
    if (error) return res.status(400).json({ success: false, message: error });

    const expense = await ShopExpense.create({ ...data, shop: ctx.shopId, seller: ctx.sellerId || null, createdBy: actor(req) });
    return res.status(201).json({ success: true, message: 'Expense added', expense });
  } catch (err) {
    console.error('ERP shopBilling createExpense error:', err);
    return res.status(500).json({ success: false, message: 'Failed to add expense', error: err.message });
  }
};

exports.updateExpense = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid expense ID' });
    }

    const { data, error } = sanitizeExpense(req.body || {});
    if (error) return res.status(400).json({ success: false, message: error });

    const expense = await ShopExpense.findOneAndUpdate({ _id: req.params.id, shop: ctx.shopId }, { $set: data }, { new: true });
    if (!expense) return res.status(404).json({ success: false, message: 'Expense not found' });
    return res.json({ success: true, message: 'Expense updated', expense });
  } catch (err) {
    console.error('ERP shopBilling updateExpense error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update expense', error: err.message });
  }
};

exports.deleteExpense = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid expense ID' });
    }

    const expense = await ShopExpense.findOneAndDelete({ _id: req.params.id, shop: ctx.shopId });
    if (!expense) return res.status(404).json({ success: false, message: 'Expense not found' });
    return res.json({ success: true, message: 'Expense deleted' });
  } catch (err) {
    console.error('ERP shopBilling deleteExpense error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete expense', error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Summary / Profit & Loss
// ─────────────────────────────────────────────────────────────────────────

const docTotalsGroup = {
  _id: null,
  count: { $sum: 1 },
  taxable: { $sum: '$subtotal' },
  tax: { $sum: '$taxTotal' },
  grandTotal: { $sum: '$grandTotal' },
  discount: { $sum: '$discountTotal' },
  paid: { $sum: '$amountPaid' },
};

function dailyGroup(dateField, valueField) {
  return [
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: `$${dateField}`, timezone: 'Asia/Kolkata' } },
        value: { $sum: `$${valueField}` },
      },
    },
  ];
}

exports.getSummary = async (req, res) => {
  try {
    const ctx = await resolveShop(req);
    if (ctx.error) return res.status(ctx.status).json({ success: false, message: ctx.error });

    const { from, to, start, end } = parseDateRange(req.query);
    const shop = ctx.shopId;
    const billMatch = { shop, status: 'active', billDate: { $gte: start, $lte: end } };
    const purchaseMatch = { shop, purchaseDate: { $gte: start, $lte: end } };
    const expenseMatch = { shop, date: { $gte: start, $lte: end } };

    const [
      salesAgg,
      purchaseAgg,
      expenseByCat,
      receivableAgg,
      payableAgg,
      salesDaily,
      purchaseDaily,
      expenseDaily,
      topItems,
      collections,
      recentBills,
      cancelledCount,
    ] = await Promise.all([
      ShopBill.aggregate([{ $match: billMatch }, { $group: docTotalsGroup }]),
      ShopPurchase.aggregate([{ $match: purchaseMatch }, { $group: docTotalsGroup }]),
      ShopExpense.aggregate([
        { $match: expenseMatch },
        { $group: { _id: '$category', amount: { $sum: '$amount' } } },
        { $sort: { amount: -1 } },
      ]),
      ShopBill.aggregate([
        { $match: { shop, status: 'active', balance: { $gt: 0 } } },
        { $group: { _id: null, amount: { $sum: '$balance' }, count: { $sum: 1 } } },
      ]),
      ShopPurchase.aggregate([
        { $match: { shop, balance: { $gt: 0 } } },
        { $group: { _id: null, amount: { $sum: '$balance' }, count: { $sum: 1 } } },
      ]),
      ShopBill.aggregate([{ $match: billMatch }, ...dailyGroup('billDate', 'grandTotal')]),
      ShopPurchase.aggregate([{ $match: purchaseMatch }, ...dailyGroup('purchaseDate', 'grandTotal')]),
      ShopExpense.aggregate([{ $match: expenseMatch }, ...dailyGroup('date', 'amount')]),
      ShopBill.aggregate([
        { $match: billMatch },
        { $unwind: '$items' },
        { $group: { _id: '$items.name', quantity: { $sum: '$items.quantity' }, amount: { $sum: '$items.total' } } },
        { $sort: { amount: -1 } },
        { $limit: 5 },
      ]),
      ShopBill.aggregate([
        { $match: { shop, status: 'active' } },
        { $unwind: '$payments' },
        { $match: { 'payments.date': { $gte: start, $lte: end } } },
        { $group: { _id: '$payments.mode', amount: { $sum: '$payments.amount' } } },
        { $sort: { amount: -1 } },
      ]),
      ShopBill.find({ shop })
        .select('billNumber billDate customer grandTotal paymentStatus status')
        .sort({ billDate: -1, createdAt: -1 })
        .limit(6)
        .lean(),
      ShopBill.countDocuments({ shop, status: 'cancelled', billDate: { $gte: start, $lte: end } }),
    ]);

    const sales = salesAgg[0] || { count: 0, taxable: 0, tax: 0, grandTotal: 0, discount: 0, paid: 0 };
    const purchases = purchaseAgg[0] || { count: 0, taxable: 0, tax: 0, grandTotal: 0, discount: 0, paid: 0 };
    const expensesTotal = expenseByCat.reduce((s, e) => s + e.amount, 0);

    const grossProfit = sales.taxable - purchases.taxable;
    const netProfit = grossProfit - expensesTotal;

    // Fill every day in range (capped) so the trend chart has a continuous axis.
    const salesMap = new Map(salesDaily.map((d) => [d._id, d.value]));
    const purchaseMap = new Map(purchaseDaily.map((d) => [d._id, d.value]));
    const expenseMap = new Map(expenseDaily.map((d) => [d._id, d.value]));
    const trend = [];
    const cursor = new Date(`${from}T12:00:00${IST_OFFSET}`);
    const last = new Date(`${to}T12:00:00${IST_OFFSET}`);
    while (cursor <= last && trend.length < 120) {
      const key = new Date(cursor.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
      trend.push({
        date: key,
        sales: round2(salesMap.get(key) || 0),
        purchases: round2(purchaseMap.get(key) || 0),
        expenses: round2(expenseMap.get(key) || 0),
      });
      cursor.setDate(cursor.getDate() + 1);
    }

    return res.json({
      success: true,
      range: { from, to },
      sales: {
        count: sales.count,
        taxable: round2(sales.taxable),
        tax: round2(sales.tax),
        grandTotal: round2(sales.grandTotal),
        discount: round2(sales.discount),
        collectedAtBilling: round2(sales.paid),
        cancelledCount,
      },
      purchases: {
        count: purchases.count,
        taxable: round2(purchases.taxable),
        tax: round2(purchases.tax),
        grandTotal: round2(purchases.grandTotal),
      },
      expenses: {
        total: round2(expensesTotal),
        byCategory: expenseByCat.map((e) => ({ category: e._id, amount: round2(e.amount) })),
      },
      profit: {
        grossProfit: round2(grossProfit),
        netProfit: round2(netProfit),
        marginPercent: sales.taxable > 0 ? round2((netProfit / sales.taxable) * 100) : 0,
      },
      gst: {
        output: round2(sales.tax),
        input: round2(purchases.tax),
        netPayable: round2(sales.tax - purchases.tax),
      },
      receivables: { amount: round2(receivableAgg[0]?.amount || 0), count: receivableAgg[0]?.count || 0 },
      payables: { amount: round2(payableAgg[0]?.amount || 0), count: payableAgg[0]?.count || 0 },
      collections: collections.map((c) => ({ mode: c._id, amount: round2(c.amount) })),
      topItems: topItems.map((t) => ({ name: t._id, quantity: t.quantity, amount: round2(t.amount) })),
      trend,
      recentBills,
    });
  } catch (err) {
    console.error('ERP shopBilling getSummary error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load shop summary', error: err.message });
  }
};
