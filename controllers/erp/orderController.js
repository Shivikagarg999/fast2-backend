const mongoose = require('mongoose');
const Order = require('../../models/order');
const User = require('../../models/user');
const Driver = require('../../models/driver');
const Shop = require('../../models/shop');
const OrderTimeline = require('../../models/orderTimeline');
const ReturnRequest = require('../../models/returnRequest');
const ErpSettings = require('../../models/erpSettings');
const { recordOrderTimeline, restoreOrderStock } = require('../../utils/erpHooks');

const DEFAULT_SLA = {
  pendingMinutes: 15,
  confirmedMinutes: 30,
  processingMinutes: 120,
  driverAssignMinutes: 20,
};

async function getSlaConfig() {
  const settings = await ErpSettings.findOne({ scopeKey: 'global' }).lean();
  return {
    ...DEFAULT_SLA,
    ...(settings?.slaThresholds || {}),
  };
}

function computeSlaBreach(order, slaConfig) {
  const now = Date.now();
  const refTime = new Date(order.updatedAt || order.createdAt).getTime();
  const ageMinutes = Math.floor((now - refTime) / 60000);
  const status = order.status;

  if (status === 'pending' && ageMinutes > slaConfig.pendingMinutes) {
    return { breached: true, label: 'Needs confirmation', severity: 'high', ageMinutes };
  }
  if (status === 'confirmed' && ageMinutes > slaConfig.confirmedMinutes) {
    return { breached: true, label: 'Needs processing', severity: 'medium', ageMinutes };
  }
  if ((status === 'processing' || status === 'accepted') && ageMinutes > slaConfig.processingMinutes) {
    return { breached: true, label: 'Taking too long', severity: 'high', ageMinutes };
  }
  if (
    (status === 'ready_for_pickup' || status === 'confirmed' || status === 'processing') &&
    !order.driver &&
    ageMinutes > slaConfig.driverAssignMinutes
  ) {
    return { breached: true, label: 'Needs driver', severity: 'medium', ageMinutes };
  }
  return { breached: false, label: '', severity: 'none', ageMinutes };
}

function buildSellerOrderScope(erpUser) {
  if (erpUser.role !== 'seller') return {};
  return { seller: erpUser.sellerId };
}

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

exports.getOrders = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      status,
      paymentMethod,
      paymentStatus,
      startDate,
      endDate,
      shopId,
      driverId,
      search,
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = req.query;

    const filter = { ...buildSellerOrderScope(req.erpUser) };

    if (status && status !== 'all') {
      filter.status = status;
    }
    if (paymentMethod && paymentMethod !== 'all') {
      filter.paymentMethod = paymentMethod;
    }
    if (paymentStatus && paymentStatus !== 'all') {
      filter.paymentStatus = paymentStatus;
    }
    if (driverId === 'unassigned') {
      filter.driver = null;
    } else if (driverId && mongoose.Types.ObjectId.isValid(driverId)) {
      filter.driver = driverId;
    }

    if (req.erpUser.role === 'admin' && shopId && mongoose.Types.ObjectId.isValid(shopId)) {
      const shopDoc = await Shop.findById(shopId).select('seller').lean();
      if (shopDoc?.seller) {
        filter.seller = shopDoc.seller;
      }
    }

    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    if (search && String(search).trim()) {
      const term = String(search).trim();
      const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const matchingUsers = await User.find({
        $or: [{ name: regex }, { phone: regex }],
      })
        .select('_id')
        .limit(50)
        .lean();

      const searchOr = [
        { orderId: regex },
        { 'shippingAddress.name': regex },
        { 'shippingAddress.phone': regex },
      ];
      if (matchingUsers.length > 0) {
        searchOr.push({ user: { $in: matchingUsers.map((u) => u._id) } });
      }
      filter.$and = filter.$and || [];
      filter.$and.push({ $or: searchOr });
    }

    const allowedSort = {
      createdAt: 'createdAt',
      finalAmount: 'finalAmount',
      status: 'status',
    };
    const sortField = allowedSort[sortBy] || 'createdAt';
    const sortDir = sortOrder === 'asc' ? 1 : -1;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [orders, total, slaConfig] = await Promise.all([
      Order.find(filter)
        .populate('user', 'name phone email')
        .populate('driver', 'name phone')
        .populate({
          path: 'seller',
          select: 'name businessName shop',
          populate: { path: 'shop', select: 'shopName' },
        })
        .populate('items.product', 'name images')
        .sort({ [sortField]: sortDir })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Order.countDocuments(filter),
      getSlaConfig(),
    ]);

    const enriched = orders.map((order) => ({
      ...order,
      sla: computeSlaBreach(order, slaConfig),
    }));

    return res.json({
      success: true,
      orders: enriched,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (err) {
    console.error('ERP getOrders error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load orders', error: err.message });
  }
};

exports.getOrdersDashboard = async (req, res) => {
  try {
    const scope = buildSellerOrderScope(req.erpUser);
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const fourteenDaysAgo = new Date(now.getTime() - 13 * 24 * 60 * 60 * 1000);
    fourteenDaysAgo.setHours(0, 0, 0, 0);

    const sellerMatch = req.erpUser.role === 'seller'
      ? { seller: new mongoose.Types.ObjectId(req.erpUser.sellerId) }
      : {};

    const [
      todayAgg,
      weekAgg,
      monthAgg,
      totalAgg,
      statusBreakdown,
      fulfillmentAgg,
      pendingReturnsCount,
      dailyTrendRaw,
      slaConfig,
      openOrdersForSla,
    ] = await Promise.all([
      Order.aggregate([
        { $match: { ...sellerMatch, createdAt: { $gte: todayStart }, status: { $ne: 'cancelled' } } },
        { $group: { _id: null, count: { $sum: 1 }, revenue: { $sum: '$finalAmount' } } },
      ]),
      Order.aggregate([
        { $match: { ...sellerMatch, createdAt: { $gte: weekStart }, status: { $ne: 'cancelled' } } },
        { $group: { _id: null, count: { $sum: 1 }, revenue: { $sum: '$finalAmount' } } },
      ]),
      Order.aggregate([
        { $match: { ...sellerMatch, createdAt: { $gte: monthStart }, status: { $ne: 'cancelled' } } },
        { $group: { _id: null, count: { $sum: 1 }, revenue: { $sum: '$finalAmount' } } },
      ]),
      Order.aggregate([
        { $match: { ...sellerMatch, status: { $ne: 'cancelled' } } },
        { $group: { _id: null, count: { $sum: 1 }, revenue: { $sum: '$finalAmount' } } },
      ]),
      Order.aggregate([
        { $match: sellerMatch },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      Order.aggregate([
        {
          $match: {
            ...sellerMatch,
            status: 'delivered',
            deliveredAt: { $ne: null },
          },
        },
        {
          $project: {
            durationMinutes: {
              $divide: [{ $subtract: ['$deliveredAt', '$createdAt'] }, 60000],
            },
          },
        },
        { $group: { _id: null, avgMinutes: { $avg: '$durationMinutes' } } },
      ]),
      ReturnRequest.countDocuments({
        ...(req.erpUser.role === 'seller' ? { seller: req.erpUser.sellerId } : {}),
        status: 'requested',
      }),
      Order.aggregate([
        { $match: { ...sellerMatch, createdAt: { $gte: fourteenDaysAgo } } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
            orders: { $sum: 1 },
            revenue: {
              $sum: {
                $cond: [{ $ne: ['$status', 'cancelled'] }, '$finalAmount', 0],
              },
            },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      getSlaConfig(),
      Order.find({
        ...scope,
        status: { $in: ['pending', 'confirmed', 'processing', 'accepted', 'ready_for_pickup'] },
      })
        .select('status driver createdAt updatedAt')
        .lean(),
    ]);

    const slaBreachCount = openOrdersForSla.filter((o) => computeSlaBreach(o, slaConfig).breached).length;

    return res.json({
      success: true,
      stats: {
        today: { count: todayAgg[0]?.count || 0, revenue: Number((todayAgg[0]?.revenue || 0).toFixed(2)) },
        week: { count: weekAgg[0]?.count || 0, revenue: Number((weekAgg[0]?.revenue || 0).toFixed(2)) },
        month: { count: monthAgg[0]?.count || 0, revenue: Number((monthAgg[0]?.revenue || 0).toFixed(2)) },
        total: { count: totalAgg[0]?.count || 0, revenue: Number((totalAgg[0]?.revenue || 0).toFixed(2)) },
        avgFulfillmentMinutes: Math.round(fulfillmentAgg[0]?.avgMinutes || 0),
        pendingReturnsCount,
        slaBreachCount,
        unassignedDriverCount: openOrdersForSla.filter((o) => !o.driver).length,
      },
      statusBreakdown: statusBreakdown.map((s) => ({ status: s._id || 'unknown', count: s.count })),
      dailyTrend: dailyTrendRaw.map((d) => ({
        date: d._id,
        orders: d.orders,
        revenue: Number((d.revenue || 0).toFixed(2)),
      })),
    });
  } catch (err) {
    console.error('ERP getOrdersDashboard error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load order dashboard', error: err.message });
  }
};

exports.getOrderDetail = async (req, res) => {
  try {
    const { orderId } = req.params;
    const scope = buildSellerOrderScope(req.erpUser);

    const query = mongoose.Types.ObjectId.isValid(orderId)
      ? { _id: orderId, ...scope }
      : { orderId, ...scope };

    const order = await Order.findOne(query)
      .populate('user', 'name phone email')
      .populate('driver', 'name phone vehicleType vehicleNumber')
      .populate({
        path: 'seller',
        select: 'name businessName email phone shop',
        populate: { path: 'shop', select: 'shopName contactPhone address' },
      })
      .populate('items.product', 'name images price variants')
      .lean();

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const [timeline, slaConfig, returnRequests] = await Promise.all([
      OrderTimeline.find({ order: order._id }).sort({ createdAt: 1 }).lean(),
      getSlaConfig(),
      ReturnRequest.find({ order: order._id }).sort({ createdAt: -1 }).lean(),
    ]);

    return res.json({
      success: true,
      order: {
        ...order,
        sla: computeSlaBreach(order, slaConfig),
      },
      timeline,
      returnRequests,
    });
  } catch (err) {
    console.error('ERP getOrderDetail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load order detail', error: err.message });
  }
};

exports.updateOrderStatus = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status, note, cancellationReason } = req.body || {};

    const validStatuses = [
      'pending',
      'confirmed',
      'accepted',
      'processing',
      'ready_for_pickup',
      'picked_up',
      'picked-up',
      'delivered',
      'cancelled',
      'return_requested',
      'returned',
      'refunded',
    ];

    if (!status || !validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid order status' });
    }

    const scope = buildSellerOrderScope(req.erpUser);
    const query = mongoose.Types.ObjectId.isValid(orderId)
      ? { _id: orderId, ...scope }
      : { orderId, ...scope };

    const existing = await Order.findOne(query);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const previousStatus = existing.status;
    const updateData = { status };
    if (status === 'delivered' && !existing.deliveredAt) {
      updateData.deliveredAt = new Date();
    }
    if (status === 'cancelled') {
      updateData.cancelledAt = new Date();
      if (cancellationReason || note) {
        updateData.cancellationReason = cancellationReason || note;
      }
    }

    const updated = await Order.findByIdAndUpdate(existing._id, updateData, { new: true })
      .populate('user', 'name phone')
      .populate('driver', 'name phone')
      .lean();

    await recordOrderTimeline({
      orderId: existing._id,
      status,
      previousStatus,
      changedBy: {
        role: req.erpUser.role,
        id: req.erpUser.id,
        name: req.erpUser.name,
      },
      note: note || cancellationReason || '',
    });

    if (status === 'cancelled' && previousStatus !== 'cancelled') {
      await restoreOrderStock({
        items: existing.items,
        orderId: existing._id,
        changeType: 'order_cancelled',
        changeReason: cancellationReason || note || `Order ${existing.orderId} cancelled`,
        changedBy: {
          role: req.erpUser.role,
          id: req.erpUser.id,
          name: req.erpUser.name,
        },
      });
    }

    return res.json({
      success: true,
      message: 'Order status updated',
      order: updated,
    });
  } catch (err) {
    console.error('ERP updateOrderStatus error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update order status', error: err.message });
  }
};

exports.assignDriver = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { driverId } = req.body || {};

    const scope = buildSellerOrderScope(req.erpUser);
    const query = mongoose.Types.ObjectId.isValid(orderId)
      ? { _id: orderId, ...scope }
      : { orderId, ...scope };

    const order = await Order.findOne(query);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    let driverDoc = null;
    if (driverId) {
      if (!mongoose.Types.ObjectId.isValid(driverId)) {
        return res.status(400).json({ success: false, message: 'Invalid driver ID' });
      }
      driverDoc = await Driver.findById(driverId).select('name phone');
      if (!driverDoc) {
        return res.status(404).json({ success: false, message: 'Driver not found' });
      }
    }

    order.driver = driverDoc ? driverDoc._id : null;
    order.driverAssignedAt = driverDoc ? new Date() : null;
    order.driverAssignedBy = req.erpUser.role === 'admin' ? req.erpUser.id : null;
    order.driverAssignmentHistory.push({
      driver: driverDoc ? driverDoc._id : null,
      assignedBy: req.erpUser.role === 'admin' ? req.erpUser.id : null,
      assignedAt: new Date(),
      action: driverDoc ? 'assigned' : 'unassigned',
    });

    await order.save();

    await recordOrderTimeline({
      orderId: order._id,
      status: order.status,
      previousStatus: order.status,
      changedBy: {
        role: req.erpUser.role,
        id: req.erpUser.id,
        name: req.erpUser.name,
      },
      note: driverDoc ? `Driver assigned: ${driverDoc.name} (${driverDoc.phone || ''})` : 'Driver unassigned',
    });

    const populated = await Order.findById(order._id).populate('driver', 'name phone').lean();
    return res.json({
      success: true,
      message: driverDoc ? 'Driver assigned' : 'Driver unassigned',
      order: populated,
    });
  } catch (err) {
    console.error('ERP assignDriver error:', err);
    return res.status(500).json({ success: false, message: 'Failed to assign driver', error: err.message });
  }
};

exports.addOrderNote = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { note } = req.body || {};

    if (!note || !String(note).trim()) {
      return res.status(400).json({ success: false, message: 'Note text is required' });
    }

    const scope = buildSellerOrderScope(req.erpUser);
    const query = mongoose.Types.ObjectId.isValid(orderId)
      ? { _id: orderId, ...scope }
      : { orderId, ...scope };

    const order = await Order.findOne(query).select('_id status');
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const entry = await recordOrderTimeline({
      orderId: order._id,
      status: order.status,
      previousStatus: order.status,
      changedBy: {
        role: req.erpUser.role,
        id: req.erpUser.id,
        name: req.erpUser.name,
      },
      note: String(note).trim(),
    });

    return res.json({ success: true, message: 'Note added', entry });
  } catch (err) {
    console.error('ERP addOrderNote error:', err);
    return res.status(500).json({ success: false, message: 'Failed to add note', error: err.message });
  }
};

exports.getSlaBreaches = async (req, res) => {
  try {
    const scope = buildSellerOrderScope(req.erpUser);
    const [slaConfig, openOrders] = await Promise.all([
      getSlaConfig(),
      Order.find({
        ...scope,
        status: { $in: ['pending', 'confirmed', 'processing', 'accepted', 'ready_for_pickup'] },
      })
        .populate('user', 'name phone')
        .populate('driver', 'name phone')
        .populate({
          path: 'seller',
          select: 'businessName shop',
          populate: { path: 'shop', select: 'shopName' },
        })
        .sort({ createdAt: 1 })
        .limit(300)
        .lean(),
    ]);

    const breaches = openOrders
      .map((order) => ({
        ...order,
        sla: computeSlaBreach(order, slaConfig),
      }))
      .filter((o) => o.sla.breached)
      .sort((a, b) => b.sla.ageMinutes - a.sla.ageMinutes);

    return res.json({
      success: true,
      thresholds: slaConfig,
      count: breaches.length,
      orders: breaches,
    });
  } catch (err) {
    console.error('ERP getSlaBreaches error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load SLA breaches', error: err.message });
  }
};

exports.exportOrdersCsv = async (req, res) => {
  try {
    const scope = buildSellerOrderScope(req.erpUser);
    const orders = await Order.find(scope)
      .populate('user', 'name phone')
      .populate('driver', 'name phone')
      .populate({
        path: 'seller',
        select: 'businessName shop',
        populate: { path: 'shop', select: 'shopName' },
      })
      .sort({ createdAt: -1 })
      .limit(1000)
      .lean();

    const headers = [
      'Order ID',
      'Customer Name',
      'Customer Phone',
      'Items Count',
      'Final Amount',
      'Payment Method',
      'Payment Status',
      'Status',
      'Driver',
      'Shop',
      'Placed At',
      'Delivered At',
    ];

    const rows = orders.map((o) =>
      [
        o.orderId || o._id,
        o.user?.name || o.shippingAddress?.name || '',
        o.user?.phone || o.shippingAddress?.phone || '',
        Array.isArray(o.items) ? o.items.length : 0,
        o.finalAmount,
        o.paymentMethod,
        o.paymentStatus,
        o.status,
        o.driver?.name || 'Unassigned',
        o.seller?.shop?.shopName || o.seller?.businessName || '',
        o.createdAt ? new Date(o.createdAt).toISOString() : '',
        o.deliveredAt ? new Date(o.deliveredAt).toISOString() : '',
      ]
        .map(escapeCsvCell)
        .join(',')
    );

    const csvContent = [headers.join(','), ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="gmkart-orders.csv"');
    return res.send(csvContent);
  } catch (err) {
    console.error('ERP exportOrdersCsv error:', err);
    return res.status(500).json({ success: false, message: 'Failed to export orders', error: err.message });
  }
};

exports.getDriversList = async (req, res) => {
  try {
    const drivers = await Driver.find({ isActive: { $ne: false } })
      .select('name phone vehicleType isOnline')
      .sort({ name: 1 })
      .limit(200)
      .lean();
    return res.json({ success: true, drivers });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to load drivers' });
  }
};
