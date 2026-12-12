const Order = require("../../../models/order");
const Driver = require("../../../models/driver");
const mongoose = require("mongoose");
const { formatOrderAmounts, formatOrdersAmounts } = require("../../../utils/orderAmounts");

const driverPopulate = {
  path: "driver",
  model: "Driver",
  select: "personalInfo workInfo vehicle"
};

const downloadOrdersByStatusCSV = async (req, res) => {
  try {
    const { status } = req.query;

    const filter = status ? { status } : {};

    const orders = await Order.find(filter)
      .populate("user", "name email phone")
      .populate("driver", "name phone")
      .populate("seller", "name")
      .populate("items.product", "name")
      .sort({ createdAt: -1 });

    if (orders.length === 0) {
      return res.status(404).json({ message: "No orders found" });
    }

    const csvHeaders = [
      // Order identifiers
      'Order ID',
      'Order Date',
      'Status',

      // Customer
      'Customer Name',
      'Customer Email',
      'Customer Phone',
      'Delivery Address',

      // Seller
      'Seller Name',

      // Driver
      'Driver Name',
      'Driver Phone',

      // Items
      'Items Count',
      'Product Names',
      'Product Quantities',

      // Financials
      'Total Order Value',
      'Handling Charge',
      'Total GST',
      'Coupon Code',
      'Coupon Discount',
      'Final Amount',
      'Wallet Deduction',
      'Cash on Delivery',

      // Payment
      'Payment Method',
      'Payment Status',

      // Seller Payout
      'Seller Payable Amount',
      'Seller GST Deduction',
      'Seller TDS Deduction',
      'Seller Net Amount',
      'Seller Payout Status',
      'Seller Paid At',

      // Platform
      'Platform Service Fee',
      'Platform GST Collection',

      // Refund
      'Refund Amount',
      'Refund Status',
      'Refunded At'
    ];

    const csvRows = orders.map(order => {
      const productNames = order.items.map(item => item.product?.name || 'N/A').join('; ');
      const productQtys = order.items.map(item => `${item.product?.name || 'N/A'} x${item.quantity}`).join('; ');
      const address = order.shippingAddress
        ? `${order.shippingAddress.addressLine}, ${order.shippingAddress.city}, ${order.shippingAddress.state} - ${order.shippingAddress.pinCode}`
        : 'N/A';

      const p = order.payout || {};
      const sellerPayout = p.seller || {};
      const platformPayout = p.platform || {};

      return [
        // Order identifiers
        order.orderId || 'N/A',
        order.createdAt ? order.createdAt.toISOString().split('T')[0] : 'N/A',
        order.status || 'N/A',

        // Customer
        order.user?.name || 'N/A',
        order.user?.email || 'N/A',
        order.user?.phone || 'N/A',
        address,

        // Seller
        order.seller?.name || 'N/A',

        // Driver
        order.driver?.name || 'N/A',
        order.driver?.phone || 'N/A',

        // Items
        order.items.length,
        productNames,
        productQtys,

        // Financials
        order.finalAmount || 0,
        order.handlingCharge || 0,
        order.totalGst || 0,
        order.coupon?.code || 'N/A',
        order.coupon?.discount || 0,
        order.finalAmount || 0,
        order.walletDeduction || 0,
        order.cashOnDelivery || 0,

        // Payment
        order.paymentMethod || 'N/A',
        order.paymentStatus || 'N/A',

        // Seller Payout
        sellerPayout.payableAmount ?? 0,
        sellerPayout.gstDeduction ?? 0,
        sellerPayout.tdsDeduction ?? 0,
        sellerPayout.netAmount ?? 0,
        sellerPayout.payoutStatus || 'N/A',
        sellerPayout.paidAt ? sellerPayout.paidAt.toISOString().split('T')[0] : 'N/A',

        // Platform
        platformPayout.serviceFee ?? 0,
        platformPayout.gstCollection ?? 0,

        // Refund
        order.refundAmount || 0,
        order.refundStatus || 'N/A',
        order.refundedAt ? order.refundedAt.toISOString().split('T')[0] : 'N/A'
      ].map(field => `"${String(field).replace(/"/g, '""')}"`).join(',');
    });

    const csvContent = [csvHeaders.join(','), ...csvRows].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="orders_${status || 'all'}_${Date.now()}.csv"`);

    res.send(csvContent);
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getAllOrders = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 10,
      status,
      paymentStatus,
      paymentMethod,
      startDate,
      endDate,
      sortBy = "createdAt",
      sortOrder = "desc"
    } = req.query;

    const filter = {};

    if (status) filter.status = status;
    if (paymentStatus) filter.paymentStatus = paymentStatus;
    if (paymentMethod) filter.paymentMethod = paymentMethod;

    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) filter.createdAt.$lte = new Date(endDate);
    }

    const sort = {};
    sort[sortBy] = sortOrder === "desc" ? -1 : 1;

    const orders = await Order.find(filter)
      .populate("user", "name email phone")
      .populate({
        path: "driver",
        model: "Driver",
        select: "personalInfo address vehicle documents bankDetails workInfo earnings deliveryStats activity payoutDetails createdAt updatedAt"
      })
      .populate({
        path: "seller",
        model: "Seller",
        select: "name email phone businessName gstNumber panNumber fssaiNumber address bankDetails approvalStatus isActive rating totalOrders totalEarnings shop createdAt updatedAt"
      })
      .populate("items.product", "name images price gstPercent description")
      .sort(sort)
      .limit(limit * 1)
      .skip((page - 1) * limit)
      .lean();

    const total = await Order.countDocuments(filter);

    res.json({
      orders: formatOrdersAmounts(orders),
      totalPages: Math.ceil(total / limit),
      currentPage: page,
      total
    });
  } catch (error) {
    console.error("Error in getAllOrders:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getOrderById = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate("user", "name email phone")
      .populate("seller", "name email")
      .populate("driver", "name phone vehicle")
      .populate("items.product", "name images category");

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    res.json(formatOrderAmounts(order));
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const updateOrderStatus = async (req, res) => {
  try {
    const { status, deliveryNotes, estimatedDelivery, trackingNumber } = req.body;

    const validStatuses = ["pending", "confirmed", "accepted", "picked-up", "delivered", "cancelled"];

    if (status && !validStatuses.includes(status)) {
      return res.status(400).json({ message: "Invalid status value" });
    }

    const existingOrder = await Order.findById(req.params.id).select('status items orderId');
    if (!existingOrder) {
      return res.status(404).json({ message: "Order not found" });
    }
    const previousStatus = existingOrder.status;

    const updateData = {};
    if (status) updateData.status = status;
    if (status === 'delivered') updateData.deliveredAt = new Date();
    if (status === 'cancelled') updateData.cancelledAt = new Date();
    if (deliveryNotes !== undefined) updateData.deliveryNotes = deliveryNotes;
    if (estimatedDelivery) updateData.estimatedDelivery = estimatedDelivery;
    if (trackingNumber) updateData.trackingNumber = trackingNumber;

    const order = await Order.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    )
      .populate("user", "name email")
      .populate("driver", "name phone");

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    try {
      const { recordOrderTimeline, restoreOrderStock } = require('../../../utils/erpHooks');
      if (status) {
        await recordOrderTimeline({
          orderId: order._id,
          status,
          previousStatus,
          changedBy: { role: 'admin', id: req.admin?._id || null, name: req.admin?.name || 'Admin' },
          note: deliveryNotes || '',
        });
        if (status === 'cancelled' && previousStatus !== 'cancelled') {
          await restoreOrderStock({
            items: existingOrder.items,
            orderId: order._id,
            changeType: 'order_cancelled',
            changeReason: `Order ${existingOrder.orderId || order._id} cancelled by admin`,
            changedBy: { role: 'admin', id: req.admin?._id || null, name: req.admin?.name || 'Admin' },
          });
        }
      }
    } catch (erpErr) {
      console.error('ERP hook error (admin updateOrderStatus):', erpErr.message);
    }

    try {
      const notificationService = require('../../../services/notificationService');
      await notificationService.notifyOrderStatus(order.user._id || order.user, order.orderId, status);
    } catch (notifError) {
      console.error('Notification error:', notifError);
    }

    try {
      const { notifyWhatsappOrderStatus } = require('../../../services/whatsappOrderNotifier');
      await notifyWhatsappOrderStatus(order, status);
    } catch (waError) {
      console.error('WhatsApp status notify error:', waError.message);
    }

    res.json({
      message: "Order updated successfully",
      order: formatOrderAmounts(order)
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const assignDriver = async (req, res) => {
  try {
    const { driverId } = req.body;
    const orderId = req.params.orderId || req.params.id;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID"
      });
    }

    if (driverId !== null && !driverId) {
      return res.status(400).json({
        success: false,
        message: "Driver ID is required"
      });
    }

    if (driverId !== null && !mongoose.Types.ObjectId.isValid(driverId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid driver ID"
      });
    }

    const order = await Order.findById(orderId);

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found"
      });
    }

    let driver = null;
    if (driverId !== null) {
      driver = await Driver.findById(driverId);

      if (!driver) {
        return res.status(404).json({
          success: false,
          message: "Driver not found"
        });
      }

      if (driver.workInfo?.status !== "approved") {
        return res.status(400).json({
          success: false,
          message: "Driver is not approved"
        });
      }
    }

    if (["delivered", "cancelled"].includes(order.status)) {
      return res.status(400).json({
        success: false,
        message: `Order is already ${order.status}`
      });
    }

    const { releaseDriverFromOrder } = require("../../../utils/driverAssignment");
    const previousDriverId = order.driver ? order.driver.toString() : null;
    const previousStatus = order.status;

    if (driverId !== null) {
      // Same as the driver tapping Accept: the order moves to "accepted" so it
      // shows in that driver's app, and the payout is fixed now.
      if (["pending", "confirmed"].includes(order.status)) {
        order.status = "accepted";
      }
      if (previousDriverId !== String(driverId) || order.driverPayout == null) {
        const { calculateDriverPayout, getOrderDistanceKm } = require("../../../utils/driverEarning");
        await order.populate({ path: "seller", select: "shop", populate: { path: "shop", select: "address" } });
        order.driverPayoutDistanceKm = getOrderDistanceKm(order);
        order.driverPayout = await calculateDriverPayout(order.driverPayoutDistanceKm);
      }
    } else if (order.status === "accepted") {
      // Unassigned before pickup: back in the pool for drivers to accept.
      order.status = order.paymentMethod === "online" && order.paymentStatus === "paid" ? "confirmed" : "pending";
      order.driverPayout = null;
      order.driverPayoutDistanceKm = null;
    }

    order.driver = driverId;
    order.driverAssignedAt = driverId === null ? null : new Date();
    if (req.admin?._id) {
      order.driverAssignedBy = req.admin._id;
    }
    order.driverAssignmentHistory = [
      ...(order.driverAssignmentHistory || []),
      {
        driver: driverId,
        assignedBy: req.admin?._id,
        assignedAt: new Date(),
        action: driverId === null ? "unassigned" : "assigned"
      }
    ];

    await order.save();

    // The old driver is free again; the new one is now busy with this order.
    if (previousDriverId && previousDriverId !== String(driverId)) {
      await releaseDriverFromOrder(previousDriverId, order._id);
    }
    if (driverId !== null) {
      await Driver.updateOne(
        { _id: driverId },
        { $set: { "workInfo.currentOrder": order._id, "workInfo.availability": "on-delivery" } }
      );
      try {
        const { emitOrderTaken } = require("../../../socketManager");
        emitOrderTaken(driverId, order._id, order.orderId); // stop it ringing on other phones
      } catch (_) {}
    }

    if (order.status !== previousStatus) {
      try {
        const { recordOrderTimeline } = require("../../../utils/erpHooks");
        await recordOrderTimeline({
          orderId: order._id,
          status: order.status,
          previousStatus,
          changedBy: { role: "admin", id: req.admin?._id || null, name: req.admin?.name || "Admin" },
          note: driverId === null ? "Driver unassigned by admin" : "Driver assigned by admin",
        });
      } catch (erpErr) {
        console.error("ERP hook error (admin assign driver):", erpErr.message);
      }
    }

    const updatedOrder = await Order.findById(order._id)
      .populate("user", "name email phone")
      .populate(driverPopulate)
      .populate("items.product", "name images category");

    if (driverId !== null) {
      try {
        const notificationService = require('../../../services/notificationService');
        const driverName = updatedOrder.driver?.personalInfo?.name || 'Your driver';
        await notificationService.sendTemplatedNotification(
          updatedOrder.user._id || updatedOrder.user,
          'driver_assigned',
          { driverName, orderId: updatedOrder.orderId },
          'delivery',
          updatedOrder.orderId,
          { orderId: updatedOrder.orderId, driverId: driverId }
        );
      } catch (notifError) {
        console.error('Notification error:', notifError);
      }
    }

    res.json({
      success: true,
      message: driverId === null ? "Driver unassigned successfully" : "Driver assigned successfully",
      order: formatOrderAmounts(updatedOrder)
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message
    });
  }
};

const getOnlineOrders = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      paymentStatus,
      startDate,
      endDate,
      sortBy = "createdAt",
      sortOrder = "desc"
    } = req.query;

    const filter = {
      paymentMethod: 'online',
      paymentStatus: 'paid'
    };

    if (paymentStatus) filter.paymentStatus = paymentStatus;

    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) filter.createdAt.$lte = new Date(endDate);
    }

    const sort = {};
    sort[sortBy] = sortOrder === "desc" ? -1 : 1;

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const orders = await Order.find(filter)
      .populate("user", "name email phone")
      .populate("seller", "name businessName")
      .populate("items.product", "name images")
      .sort(sort)
      .limit(parseInt(limit))
      .skip(skip);

    const total = await Order.countDocuments(filter);

    res.json({
      success: true,
      orders: formatOrdersAmounts(orders),
      total,
      page: parseInt(page),
      totalPages: Math.ceil(total / limit)
    });
  } catch (error) {
    console.error('Get online orders error:', error);
    res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message
    });
  }
};

const updatePaymentStatus = async (req, res) => {
  try {
    const { paymentStatus } = req.body;

    if (!paymentStatus || !["pending", "paid"].includes(paymentStatus)) {
      return res.status(400).json({ message: "Valid payment status is required" });
    }

    const order = await Order.findByIdAndUpdate(
      req.params.id,
      { paymentStatus },
      { new: true, runValidators: true }
    )
      .populate("user", "name email")
      .populate("driver", "name phone");

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    res.json({
      message: "Payment status updated successfully",
      order: formatOrderAmounts(order)
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const cancelOrder = async (req, res) => {
  try {
    const order = await Order.findByIdAndUpdate(
      req.params.id,
      { status: "cancelled" },
      { new: true }
    )
      .populate("user", "name email")
      .populate("driver", "name phone");

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    res.json({
      message: "Order cancelled successfully",
      order: formatOrderAmounts(order)
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Permanently deletes order documents (not the same as cancelOrder above,
// which only sets status to "cancelled"). Also cleans up the SellerPayout
// records created for each order and clears the order off any driver it's
// still assigned to, so nothing is left pointing at a deleted order. This
// is destructive and removes financial/audit history - only use for
// genuinely unwanted records (e.g. test orders), not as a substitute for cancellation.
const bulkDeleteOrders = async (req, res) => {
  try {
    const { orderIds } = req.body;
    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({ success: false, message: "orderIds array is required" });
    }

    const SellerPayout = mongoose.model("SellerPayout");

    let deletedCount = 0;
    const errors = [];

    for (const orderId of orderIds) {
      try {
        const order = await Order.findByIdAndDelete(orderId);
        if (!order) {
          errors.push(`Order ${orderId} not found`);
          continue;
        }

        await SellerPayout.deleteMany({ order: order._id });
        await Driver.updateMany(
          { "workInfo.currentOrder": order._id },
          { $set: { "workInfo.currentOrder": null } }
        );

        deletedCount++;
      } catch (error) {
        errors.push(`Order ${orderId}: ${error.message}`);
      }
    }

    res.json({
      success: true,
      message: `Deleted ${deletedCount} of ${orderIds.length} orders`,
      deletedCount,
      errors: errors.length > 0 ? errors : null
    });
  } catch (error) {
    console.error("Bulk delete orders error:", error);
    res.status(500).json({
      success: false,
      message: "Server error during bulk delete",
      error: error.message
    });
  }
};

const getOrderStats = async (req, res) => {
  try {
    const { period = "month" } = req.query; // day, week, month, year

    console.log("=== ORDER STATS DEBUG ===");
    console.log("Period received:", period);

    const now = new Date();
    let startDate = new Date();

    switch (period) {
      case "day":
        startDate.setHours(0, 0, 0, 0);
        break;
      case "week":
        startDate.setDate(now.getDate() - 7);
        break;
      case "month":
        startDate.setMonth(now.getMonth() - 1);
        break;
      case "year":
        startDate.setFullYear(now.getFullYear() - 1);
        break;
      default:
        startDate.setMonth(now.getMonth() - 1);
    }

    console.log("Start Date:", startDate);
    console.log("Current Date:", now);

    const totalOrders = await Order.countDocuments();

    const recentOrders = await Order.countDocuments({
      createdAt: { $gte: startDate }
    });

    const ordersByStatus = await Order.aggregate([
      {
        $match: {
          createdAt: { $gte: startDate }
        }
      },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 }
        }
      }
    ]);

    console.log("Orders by status result:", ordersByStatus);

    // Total revenue
    const revenueStats = await Order.aggregate([
      {
        $match: {
          paymentStatus: "paid",
          createdAt: { $gte: startDate }
        }
      },
      {
        $group: {
          _id: null,
          totalRevenue: { $sum: "$finalAmount" },
          averageOrderValue: { $avg: "$finalAmount" }
        }
      }
    ]);

    // Monthly revenue (for charts) - filtered by period
    const monthlyRevenue = await Order.aggregate([
      {
        $match: {
          paymentStatus: "paid",
          createdAt: { $gte: startDate }
        }
      },
      {
        $group: {
          _id: { $month: "$createdAt" },
          revenue: { $sum: "$finalAmount" },
          orders: { $sum: 1 }
        }
      },
      {
        $sort: { "_id": 1 }
      }
    ]);

    const response = {
      totalOrders,
      recentOrders,
      ordersByStatus: ordersByStatus.reduce((acc, curr) => {
        acc[curr._id] = curr.count;
        return acc;
      }, {}),
      revenue: revenueStats[0] || { totalRevenue: 0, averageOrderValue: 0 },
      monthlyRevenue,
      debug: {
        period,
        startDate,
        currentDate: now
      }
    };

    console.log("Response summary:", {
      totalOrders,
      recentOrders,
      statusCount: ordersByStatus.length,
      revenueCount: revenueStats.length,
      monthlyRevenueCount: monthlyRevenue.length
    });
    console.log("=== END DEBUG ===\n");

    res.json(response);
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getFreshOrders = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 10,
      status,
      paymentStatus
    } = req.query;

    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const filter = {
      createdAt: { $gte: twentyFourHoursAgo }
    };

    if (status) filter.status = status;
    if (paymentStatus) filter.paymentStatus = paymentStatus;

    const orders = await Order.find(filter)
      .populate("user", "name email phone")
      .populate("driver", "name phone")
      .populate("items.product", "name images")
      .sort({ createdAt: -1 })
      .limit(limit * 1)
      .skip((page - 1) * limit);

    const total = await Order.countDocuments(filter);

    res.json({
      orders: formatOrdersAmounts(orders),
      totalPages: Math.ceil(total / limit),
      currentPage: page,
      total,
      timeRange: "last 24 hours"
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getFreshOrdersNotifications = async (req, res) => {
  try {
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const freshOrders = await Order.find({
      createdAt: { $gte: twentyFourHoursAgo }
    })
      .populate("user", "name email")
      .populate("items.product", "name")
      .sort({ createdAt: -1 })
      .limit(20);

    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000);

    const ordersLastHour = await Order.countDocuments({
      createdAt: { $gte: oneHourAgo }
    });

    const ordersLastSixHours = await Order.countDocuments({
      createdAt: { $gte: sixHoursAgo }
    });

    const freshOrdersByStatus = await Order.aggregate([
      {
        $match: {
          createdAt: { $gte: twentyFourHoursAgo }
        }
      },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 }
        }
      }
    ]);

    const notificationSummary = {
      totalFreshOrders: freshOrders.length,
      ordersLastHour,
      ordersLastSixHours,
      freshOrdersByStatus: freshOrdersByStatus.reduce((acc, curr) => {
        acc[curr._id] = curr.count;
        return acc;
      }, {}),
      latestOrders: formatOrdersAmounts(freshOrders.slice(0, 5)),
      timestamp: new Date()
    };

    res.json(notificationSummary);
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getFreshOrdersStats = async (req, res) => {
  try {
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const totalFreshOrders = await Order.countDocuments({
      createdAt: { $gte: twentyFourHoursAgo }
    });

    const freshOrdersByStatus = await Order.aggregate([
      {
        $match: {
          createdAt: { $gte: twentyFourHoursAgo }
        }
      },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 }
        }
      }
    ]);

    const freshOrdersRevenue = await Order.aggregate([
      {
        $match: {
          createdAt: { $gte: twentyFourHoursAgo },
          paymentStatus: "paid"
        }
      },
      {
        $group: {
          _id: null,
          totalRevenue: { $sum: "$finalAmount" },
          averageOrderValue: { $avg: "$finalAmount" },
          orderCount: { $sum: 1 }
        }
      }
    ]);

    const hourlyDistribution = await Order.aggregate([
      {
        $match: {
          createdAt: { $gte: twentyFourHoursAgo }
        }
      },
      {
        $group: {
          _id: { $hour: "$createdAt" },
          count: { $sum: 1 },
          revenue: { $sum: "$finalAmount" }
        }
      },
      {
        $sort: { "_id": 1 }
      }
    ]);

    res.json({
      totalFreshOrders,
      freshOrdersByStatus: freshOrdersByStatus.reduce((acc, curr) => {
        acc[curr._id] = curr.count;
        return acc;
      }, {}),
      revenue: freshOrdersRevenue[0] || {
        totalRevenue: 0,
        averageOrderValue: 0,
        orderCount: 0
      },
      hourlyDistribution,
      timeRange: {
        start: twentyFourHoursAgo,
        end: new Date()
      }
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getLiveOrders = async (req, res) => {
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

    const [ongoing, completedToday] = await Promise.all([
      Order.find({ status: { $in: ['accepted', 'picked-up'] } })
        .populate('user', 'name phone')
        .populate(driverPopulate)
        .select('orderId status createdAt shippingAddress items totalAmount')
        .sort({ createdAt: -1 })
        .lean(),

      Order.find({
        status: 'delivered',
        $or: [
          { deliveredAt: { $gte: todayStart, $lte: todayEnd } },
          { deliveredAt: null, updatedAt: { $gte: todayStart, $lte: todayEnd } },
        ],
      })
        .populate('user', 'name phone')
        .populate(driverPopulate)
        .select('orderId status createdAt updatedAt shippingAddress items totalAmount')
        .sort({ updatedAt: -1 })
        .lean(),
    ]);

    res.json({ success: true, ongoing, completedToday });
  } catch (error) {
    console.error('getLiveOrders error:', error);
    res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
};

module.exports = {
  getAllOrders,
  getOrderById,
  updateOrderStatus,
  assignDriver,
  updatePaymentStatus,
  cancelOrder,
  bulkDeleteOrders,
  getOrderStats,
  getFreshOrders,
  getFreshOrdersNotifications,
  getFreshOrdersStats,
  getOnlineOrders,
  getLiveOrders,
  downloadOrdersByStatusCSV
};
