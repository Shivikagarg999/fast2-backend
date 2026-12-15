const mongoose = require('mongoose');
const Order = require('../../../models/order');
const ShopBill = require('../../../models/shopBill');
const { ownerCtx, isId, escapeRegex, parsePaging, paging, parseDay, sendError } = require('./context');
const { r2 } = require('../../../utils/procurementCalc');

// Customer side reads what GMKart already has: users + orders (app, website,
// WhatsApp) and shop counter bills. Nothing is copied.

const User = () => mongoose.models.User || require('../../../models/user');

const orderScope = (ctx) => (ctx.ownerType === 'seller' ? { seller: ctx.seller } : {});
const billScope = (ctx) => (ctx.ownerType === 'seller' ? (ctx.shopId ? { shop: ctx.shopId } : { seller: ctx.seller }) : {});

// ─── Customer Master ──────────────────────────────────────────────────────────
exports.listCustomers = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query, 25);
    const userMatch = {};
    if (req.query.search) {
      const term = String(req.query.search).trim();
      const rx = new RegExp(escapeRegex(term), 'i');
      const digits = term.replace(/\D/g, '');
      userMatch.$or = [{ name: rx }, { email: rx }, { phone: rx }, ...(digits.length >= 4 ? [{ phone: new RegExp(digits.slice(-10)) }] : [])];
    }
    const Users = User();
    const sortKey = { orders: 'orders', spent: 'spent', last: 'lastOrderAt' }[req.query.sortBy] || 'lastOrderAt';

    // Customers = people who ordered (for a seller: from that seller)
    const pipeline = [
      { $match: { ...orderScope(ctx), status: { $ne: 'cancelled' }, user: { $ne: null } } },
      {
        $group: {
          _id: '$user',
          orders: { $sum: 1 },
          delivered: { $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, 1, 0] } },
          spent: { $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, '$finalAmount', 0] } },
          due: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'delivered'] }, { $ne: ['$paymentStatus', 'paid'] }] }, '$finalAmount', 0] } },
          lastOrderAt: { $max: '$createdAt' },
          firstOrderAt: { $min: '$createdAt' },
          cod: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'cod'] }, 1, 0] } },
          lastAddress: { $last: '$shippingAddress' },
        },
      },
      { $lookup: { from: Users.collection.name, localField: '_id', foreignField: '_id', as: 'u' } },
      { $unwind: '$u' },
      ...(userMatch.$or ? [{ $match: { $or: userMatch.$or.map((c) => { const [k, v] = Object.entries(c)[0]; return { [`u.${k}`]: v }; }) } }] : []),
      ...(req.query.minOrders ? [{ $match: { orders: { $gte: Number(req.query.minOrders) || 1 } } }] : []),
      ...(req.query.due === '1' ? [{ $match: { due: { $gt: 0 } } }] : []),
      { $sort: { [sortKey]: req.query.sortOrder === 'asc' ? 1 : -1 } },
      { $facet: { rows: [{ $skip: skip }, { $limit: limit }], total: [{ $count: 'n' }] } },
    ];
    const [out] = await Order.aggregate(pipeline);
    const rows = (out?.rows || []).map((r) => ({
      _id: r._id,
      customerCode: `CU-${String(r._id).slice(-6).toUpperCase()}`,
      name: r.u.name || r.lastAddress?.name || 'Customer',
      phone: r.u.phone || r.lastAddress?.phone || '',
      email: r.u.email || '',
      city: r.lastAddress?.city || '',
      pincode: r.lastAddress?.pinCode || '',
      address: r.lastAddress ? [r.lastAddress.addressLine, r.lastAddress.city, r.lastAddress.pinCode].filter(Boolean).join(', ') : '',
      orders: r.orders,
      delivered: r.delivered,
      codOrders: r.cod,
      spent: r2(r.spent),
      due: r2(r.due),
      firstOrderAt: r.firstOrderAt,
      lastOrderAt: r.lastOrderAt,
      wallet: r.u.wallet?.balance ?? r.u.wallet ?? 0,
      joinedAt: r.u.createdAt,
    }));
    return res.json({ success: true, customers: rows, pagination: paging(page, limit, out?.total?.[0]?.n || 0) });
  } catch (err) {
    return sendError(res, err, 'load customers');
  }
};

exports.getCustomer = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid customer' });
    const user = await User().findById(req.params.id).select('name email phone createdAt wallet address').lean();
    if (!user) return res.status(404).json({ success: false, message: 'Customer not found' });
    const orders = await Order.find({ ...orderScope(ctx), user: user._id })
      .select('orderId createdAt status finalAmount paymentMethod paymentStatus deliveredAt shippingAddress items')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    if (ctx.ownerType === 'seller' && !orders.length) return res.status(404).json({ success: false, message: 'This customer has not ordered from you' });
    return res.json({
      success: true,
      customer: { ...user, customerCode: `CU-${String(user._id).slice(-6).toUpperCase()}` },
      orders: orders.map((o) => ({ ...o, itemCount: o.items?.length || 0, items: undefined })),
    });
  } catch (err) {
    return sendError(res, err, 'load customer');
  }
};

// ─── Customer Sales Invoices (GMKart orders) ─────────────────────────────────
exports.salesInvoices = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query);
    const filter = { ...orderScope(ctx), status: req.query.status || 'delivered' };
    if (req.query.status === 'all') filter.status = { $ne: 'cancelled' };
    const from = parseDay(req.query.from);
    const to = parseDay(req.query.to, true);
    const dateField = filter.status === 'delivered' ? 'deliveredAt' : 'createdAt';
    if (from || to) filter[dateField] = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    if (req.query.paymentMethod) filter.paymentMethod = req.query.paymentMethod;
    if (req.query.paymentStatus) filter.paymentStatus = req.query.paymentStatus;
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      filter.$or = [{ orderId: rx }, { 'shippingAddress.name': rx }, { 'shippingAddress.phone': rx }];
    }
    const [orders, total, sums] = await Promise.all([
      Order.find(filter)
        .select('orderId createdAt deliveredAt status user shippingAddress finalAmount totalGst handlingCharge deliveryCharges paymentMethod paymentStatus invoiceNumbers seller')
        .populate('user', 'name phone')
        .sort({ [dateField]: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Order.countDocuments(filter),
      Order.aggregate([{ $match: filter }, { $group: { _id: null, total: { $sum: '$finalAmount' }, gst: { $sum: { $ifNull: ['$totalGst', 0] } } } }]),
    ]);
    const invNo = (o) => {
      const m = o.invoiceNumbers || {};
      const vals = m instanceof Map ? [...m.values()] : Object.values(m);
      if (ctx.ownerType === 'seller') return (m instanceof Map ? m.get(String(ctx.seller)) : m[String(ctx.seller)]) || '';
      return vals.join(', ');
    };
    return res.json({
      success: true,
      invoices: orders.map((o) => ({
        _id: o._id,
        orderId: o.orderId,
        invoiceNumber: invNo(o),
        date: o.deliveredAt || o.createdAt,
        status: o.status,
        customer: o.shippingAddress?.name || o.user?.name || 'Customer',
        phone: o.shippingAddress?.phone || o.user?.phone || '',
        city: o.shippingAddress?.city || '',
        gst: r2(o.totalGst || 0),
        total: r2(o.finalAmount || 0),
        paymentMethod: o.paymentMethod,
        paymentStatus: o.paymentStatus,
      })),
      totals: { total: r2(sums[0]?.total || 0), gst: r2(sums[0]?.gst || 0) },
      pagination: paging(page, limit, total),
    });
  } catch (err) {
    return sendError(res, err, 'load sales invoices');
  }
};

// ─── Customer Receipts: money received from customers ────────────────────────
exports.customerReceipts = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const { page, limit, skip } = parsePaging(req.query, 25);
    const from = parseDay(req.query.from) || new Date(Date.now() - 30 * 86400000);
    const to = parseDay(req.query.to, true) || new Date();
    const source = req.query.source || 'all';
    const rows = [];

    if (source === 'all' || source === 'orders') {
      const orders = await Order.find({
        ...orderScope(ctx),
        paymentStatus: 'paid',
        $or: [
          { paymentMethod: 'online', paidAt: { $gte: from, $lte: to } },
          { paymentMethod: 'online', paidAt: null, createdAt: { $gte: from, $lte: to } },
          { paymentMethod: 'cod', deliveredAt: { $gte: from, $lte: to } },
        ],
      })
        .select('orderId paymentMethod paymentGateway paidAt deliveredAt createdAt finalAmount walletDeduction cashOnDelivery razorpayPaymentId shippingAddress user')
        .populate('user', 'name phone')
        .lean();
      for (const o of orders) {
        const date = o.paymentMethod === 'online' ? o.paidAt || o.createdAt : o.deliveredAt;
        const customer = o.shippingAddress?.name || o.user?.name || 'Customer';
        if (o.walletDeduction > 0) {
          rows.push({ date, source: 'order', ref: o.orderId, refId: o._id, customer, mode: 'wallet', reference: '', amount: r2(o.walletDeduction) });
        }
        const main = o.paymentMethod === 'cod' ? o.cashOnDelivery || r2(o.finalAmount - (o.walletDeduction || 0)) : r2(o.finalAmount - (o.walletDeduction || 0));
        if (main > 0) {
          rows.push({
            date,
            source: 'order',
            ref: o.orderId,
            refId: o._id,
            customer,
            mode: o.paymentMethod === 'cod' ? 'cash (COD)' : o.paymentGateway || 'online',
            reference: o.razorpayPaymentId || '',
            amount: r2(main),
          });
        }
      }
    }
    if (source === 'all' || source === 'shop') {
      const bills = await ShopBill.find({ ...billScope(ctx), status: 'active', 'payments.date': { $gte: from, $lte: to } })
        .select('billNumber customer payments')
        .lean();
      for (const b of bills) {
        for (const p of b.payments || []) {
          if (p.date < from || p.date > to) continue;
          rows.push({ date: p.date, source: 'shop_bill', ref: b.billNumber, refId: b._id, customer: b.customer?.name || 'Walk-in', mode: p.mode, reference: p.note || '', amount: r2(p.amount) });
        }
      }
    }
    let list = rows;
    if (req.query.mode) list = list.filter((r) => String(r.mode).toLowerCase().includes(String(req.query.mode).toLowerCase()));
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      list = list.filter((r) => rx.test(r.ref) || rx.test(r.customer) || rx.test(r.reference));
    }
    list.sort((a, b) => new Date(b.date) - new Date(a.date));
    const byMode = {};
    list.forEach((r) => (byMode[r.mode] = r2((byMode[r.mode] || 0) + r.amount)));
    return res.json({
      success: true,
      receipts: list.slice(skip, skip + limit),
      totals: { amount: r2(list.reduce((s, r) => s + r.amount, 0)), byMode },
      pagination: paging(page, limit, list.length),
      from,
      to,
    });
  } catch (err) {
    return sendError(res, err, 'load customer receipts');
  }
};

// ─── Receivables: money still to come from customers ─────────────────────────
exports.receivables = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const now = Date.now();
    const age = (d) => {
      const days = Math.floor((now - new Date(d).getTime()) / 86400000);
      return days <= 30 ? 'd0_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90';
    };
    const [orders, bills] = await Promise.all([
      // delivered but payment not marked received (COD not collected / online pending)
      Order.find({ ...orderScope(ctx), status: 'delivered', paymentStatus: { $ne: 'paid' } })
        .select('orderId deliveredAt finalAmount walletDeduction paymentMethod shippingAddress user driver')
        .populate('user', 'name phone')
        .lean(),
      ShopBill.find({ ...billScope(ctx), status: 'active', balance: { $gt: 0.009 } }).select('billNumber billDate customer grandTotal balance shop').lean(),
    ]);
    const groups = new Map();
    const add = (key, name, phone, kind, doc) => {
      const g = groups.get(key) || { key, name, phone, total: 0, d0_30: 0, d31_60: 0, d61_90: 0, d90: 0, documents: [] };
      g.total = r2(g.total + doc.amount);
      g[age(doc.date)] = r2(g[age(doc.date)] + doc.amount);
      g.documents.push({ kind, ...doc });
      groups.set(key, g);
    };
    for (const o of orders) {
      const amt = r2((o.finalAmount || 0) - (o.walletDeduction || 0));
      if (amt <= 0) continue;
      const key = o.user ? String(o.user._id) : `ph-${o.shippingAddress?.phone}`;
      add(key, o.shippingAddress?.name || o.user?.name || 'Customer', o.shippingAddress?.phone || o.user?.phone || '', 'order', {
        ref: o.orderId,
        refId: o._id,
        date: o.deliveredAt,
        amount: amt,
        note: o.paymentMethod === 'cod' ? 'COD not marked collected' : 'Online payment pending',
      });
    }
    for (const b of bills) {
      const key = `bill-${(b.customer?.phone || b.customer?.name || 'walkin').toLowerCase()}`;
      add(key, b.customer?.name || 'Walk-in Customer', b.customer?.phone || '', 'shop_bill', {
        ref: b.billNumber,
        refId: b._id,
        date: b.billDate,
        amount: r2(b.balance),
        note: `Credit sale, bill ₹${b.grandTotal}`,
      });
    }
    const rows = [...groups.values()].sort((a, b) => b.total - a.total);
    const totals = rows.reduce((t, r) => {
      ['total', 'd0_30', 'd31_60', 'd61_90', 'd90'].forEach((k) => (t[k] = r2(t[k] + r[k])));
      return t;
    }, { total: 0, d0_30: 0, d31_60: 0, d61_90: 0, d90: 0 });
    return res.json({ success: true, customers: rows, totals });
  } catch (err) {
    return sendError(res, err, 'load receivables');
  }
};
