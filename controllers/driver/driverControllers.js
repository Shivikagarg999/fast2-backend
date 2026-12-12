const mongoose = require('mongoose');
const Order = require("../../models/order");
const Driver = require("../../models/driver");
const DriverEarning = require('../../models/driverEarnings');
const { sendTemplatedNotification } = require("../../services/notificationService");
const { notifyWhatsappOrderStatus } = require("../../services/whatsappOrderNotifier");
const { notifyOrderTaken } = require("../../services/driverNotificationService");
const { emitOrderTaken, serverLog, getIo } = require("../../socketManager");
const { formatOrderAmounts, formatOrdersAmounts } = require("../../utils/orderAmounts");
const { calculateDriverPayout, getOrderDistanceKm, getDriverPayoutSlabs, payoutFromSlabsOrDistance } = require("../../utils/driverEarning");

// Orders a driver can pick up: COD orders start "pending"; paid online orders
// start "confirmed". An online order that hasn't been paid isn't ready yet.
const ACCEPTABLE_STATUSES = ["pending", "confirmed"];
const isReadyForDriver = (order) =>
  ACCEPTABLE_STATUSES.includes(order.status) &&
  !(order.paymentMethod === "online" && order.paymentStatus !== "paid");

const findOrderByIdOrCustomId = (orderId) => {
  const query = mongoose.Types.ObjectId.isValid(orderId)
    ? { $or: [{ _id: orderId }, { orderId }] }
    : { orderId };
  return Order.findOne(query);
};

exports.getPendingOrders = async (req, res) => {
  try {
    const driver = await Driver.findById(req.driver.driverId)
      .select('workInfo.currentLocation.coordinates workInfo.currentPincode')
      .lean();

    const driverLat = driver?.workInfo?.currentLocation?.coordinates?.lat;
    const driverLng = driver?.workInfo?.currentLocation?.coordinates?.lng;
    const driverPincode = driver?.workInfo?.currentPincode;

    const hasValidLocation = driverLat && driverLng && driverLat !== 0 && driverLng !== 0;

    const baseFilter = {
      status: { $in: ACCEPTABLE_STATUSES },
      driver: null,
      // unpaid online orders aren't ready for pickup yet
      $nor: [{ paymentMethod: "online", paymentStatus: { $ne: "paid" } }]
    };

    if (hasValidLocation) {
      const deltaLat = 10 / 111;
      const deltaLng = 10 / (111 * Math.cos(driverLat * Math.PI / 180));
      const orConditions = [
        // orders with valid lat/lng within 10 km
        {
          'shippingAddress.lat': { $gt: 0, $gte: driverLat - deltaLat, $lte: driverLat + deltaLat },
          'shippingAddress.lng': { $gt: 0, $gte: driverLng - deltaLng, $lte: driverLng + deltaLng },
        },
      ];
      // orders without lat/lng but same pincode
      if (driverPincode) {
        orConditions.push({
          $or: [
            { 'shippingAddress.lat': { $in: [null, 0] } },
            { 'shippingAddress.lat': { $exists: false } },
          ],
          'shippingAddress.pinCode': driverPincode,
        });
      }
      baseFilter.$or = orConditions;
    } else if (driverPincode) {
      baseFilter['shippingAddress.pinCode'] = driverPincode;
    }

    const pendingOrders = await Order.find(baseFilter)
      .populate("user", "name email phone")
      .populate({
        path: "seller",
        select: "name businessName phone shop",
        populate: { path: "shop", select: "shopName address contactPhone" }
      })
      .populate({
        path: "items.product",
        select: "name shop",
        populate: { path: "shop", select: "shopName address contactPhone" }
      })
      .sort({ createdAt: -1 });

    const payoutSlabs = await getDriverPayoutSlabs();
    const ordersWithPayout = formatOrdersAmounts(pendingOrders).map((order) => {
      const distanceKm = getOrderDistanceKm(order);
      return {
        ...order,
        driverEarning: payoutFromSlabsOrDistance(distanceKm, payoutSlabs),
        distanceKm,
        pickupAddress: order.seller?.shop?.address || null,
        dropAddress: order.shippingAddress || null,
      };
    });

    res.status(200).json({
      success: true,
      count: pendingOrders.length,
      data: ordersWithPayout,
    });
  } catch (error) {
    console.error("Error fetching pending orders:", error);
    res.status(500).json({
      success: false,
      message: "Internal Server Error"
    });
  }
};

// @desc    Lightweight single-order preview for the ring/incoming-order
//          screen — payout, pickup/drop address and distance, before the
//          driver has accepted (so any online driver can look it up).
// @route   GET /api/driver/orders/:orderId/preview
exports.getOrderPreview = async (req, res) => {
  try {
    const order = await findOrderByIdOrCustomId(req.params.orderId)
      .select("orderId subtotal total items shippingAddress seller paymentMethod")
      .populate({
        path: "seller",
        select: "shop",
        populate: { path: "shop", select: "shopName address" }
      })
      .populate("items.product", "name")
      .lean();

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const distanceKm = getOrderDistanceKm(order);
    const driverEarning = await calculateDriverPayout(distanceKm);

    res.status(200).json({
      success: true,
      data: {
        orderId: order._id,
        orderCustomId: order.orderId,
        itemCount: order.items?.length || 0,
        total: order.total,
        paymentMethod: order.paymentMethod,
        driverEarning,
        distanceKm,
        pickupAddress: order.seller?.shop
          ? { name: order.seller.shop.shopName, ...order.seller.shop.address }
          : null,
        dropAddress: order.shippingAddress || null
      }
    });
  } catch (error) {
    console.error("Error fetching order preview:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

exports.acceptOrder = async (req, res) => {
  try {
    const { orderId } = req.params;

    const driver = await Driver.findById(req.driver.driverId);
    if (!driver) {
      return res.status(404).json({ success: false, message: "Driver not found" });
    }

    if (driver.workInfo.availability !== "online") {
      return res.status(400).json({ success: false, message: "Driver must be online to accept an order" });
    }

    const order = await findOrderByIdOrCustomId(orderId).populate({
      path: "seller",
      select: "shop",
      populate: { path: "shop", select: "address" }
    });
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (order.driver) {
      return res.status(400).json({ success: false, message: "Order already assigned to another driver" });
    }

    if (!isReadyForDriver(order)) {
      return res.status(400).json({ success: false, message: "Order is not available for acceptance" });
    }

    const prevAcceptStatus = order.status;

    // Locked in now so later admin rate changes never affect what this driver
    // was already promised for this specific delivery.
    const driverPayoutDistanceKm = getOrderDistanceKm(order);
    const driverPayout = await calculateDriverPayout(driverPayoutDistanceKm);

    // Claim the order atomically: if two drivers tap Accept together, only
    // the first update matches (driver still null) and the other is refused.
    const claimed = await Order.findOneAndUpdate(
      { _id: order._id, driver: null, status: { $in: ACCEPTABLE_STATUSES } },
      {
        $set: {
          driver: driver._id,
          status: "accepted",
          driverPayoutDistanceKm,
          driverPayout,
          ...(!order.finalAmount && { finalAmount: order.total })
        }
      },
      { new: true }
    );
    if (!claimed) {
      return res.status(409).json({ success: false, message: "Order already assigned to another driver" });
    }
    order.driver = claimed.driver;
    order.status = claimed.status;
    order.driverPayout = claimed.driverPayout;
    order.driverPayoutDistanceKm = claimed.driverPayoutDistanceKm;

    try {
      const { recordOrderTimeline } = require('../../utils/erpHooks');
      await recordOrderTimeline({
        orderId: order._id,
        status: 'accepted',
        previousStatus: prevAcceptStatus,
        changedBy: { role: 'driver', id: driver._id, name: driver.name || 'Driver' },
        note: 'Order accepted by driver',
      });
    } catch (erpErr) {
      console.error('ERP hook error (driver accept):', erpErr.message);
    }

    driver.workInfo.currentOrder = order._id;
    driver.workInfo.availability = "on-delivery";
    await driver.save();

    notifyWhatsappOrderStatus(order, "accepted");

    serverLog(`Driver ${driver._id} accepted order ${order.orderId}`, 'success');

    // FCM: notify other drivers (works when app is backgrounded/killed)
    notifyOrderTaken(driver._id, order._id, order.orderId)
      .catch(e => console.error('notifyOrderTaken error:', e.message));

    // Socket: stop ringing on all other connected driver apps instantly
    emitOrderTaken(driver._id, order._id, order.orderId);

    res.status(200).json({
      success: true,
      message: "Order accepted successfully",
      data: {
        orderId: order.orderId,
        orderCustomId: order.orderId,
        driverId: driver._id,
        driverPayout: order.driverPayout,
        distanceKm: order.driverPayoutDistanceKm
      }
    });
  } catch (error) {
    console.error("Error accepting order:", error);
    res.status(500).json({
      success: false,
      message: "Internal Server Error"
    });
  }
};

exports.toggleAvailability = async (req, res) => {
  try {
    const driver = await Driver.findById(req.driver.driverId);
    if (!driver) {
      return res.status(404).json({ success: false, message: "Driver not found" });
    }

    const { availability, pincode } = req.body;

    if (!["online", "offline"].includes(availability)) {
      return res.status(400).json({ success: false, message: "Invalid availability value" });
    }

    driver.workInfo.availability = availability;

    if (availability === "online" && pincode) {
      driver.workInfo.currentPincode = pincode;
    }

    await driver.save();

    res.status(200).json({
      success: true,
      message: `Driver is now ${availability}`,
      data: {
        driverId: driver._id,
        availability: driver.workInfo.availability,
        currentPincode: driver.workInfo.currentPincode,
      },
    });
  } catch (error) {
    console.error("Error updating availability:", error);
    res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
};

exports.markOrderPickedUp = async (req, res) => {
  try {
    const { orderId } = req.params;
    const driver = await Driver.findById(req.driver.driverId);
    if (!driver) {
      return res.status(404).json({ success: false, message: "Driver not found" });
    }

    const order = await findOrderByIdOrCustomId(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (order.driver?.toString() !== driver._id.toString()) {
      return res.status(403).json({ success: false, message: "You are not assigned to this order" });
    }

    if (order.status !== "accepted") {
      return res.status(400).json({ success: false, message: "Order not in confirmed state" });
    }

    const prevPickupStatus = order.status;
    order.status = "picked-up";
    await order.save();

    try {
      const { recordOrderTimeline } = require('../../utils/erpHooks');
      await recordOrderTimeline({
        orderId: order._id,
        status: 'picked-up',
        previousStatus: prevPickupStatus,
        changedBy: { role: 'driver', id: req.driver?._id || null, name: req.driver?.name || 'Driver' },
        note: 'Order picked up by driver',
      });
    } catch (erpErr) {
      console.error('ERP hook error (driver pickup):', erpErr.message);
    }

    notifyWhatsappOrderStatus(order, "picked-up");

    res.status(200).json({
      success: true,
      message: "Order marked as picked up successfully",
      data: { orderId: order._id, status: order.status }
    });
  } catch (error) {
    console.error("Error marking pickup:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

exports.verifySecretCodeAndPayment = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { secretCode, paidAmount } = req.body;

    const driver = await Driver.findById(req.driver.driverId);
    if (!driver) {
      return res.status(404).json({ success: false, message: "Driver not found" });
    }

    const order = await findOrderByIdOrCustomId(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (order.driver?.toString() !== driver._id.toString()) {
      return res.status(403).json({ success: false, message: "You are not assigned to this order" });
    }

    if (order.status !== "picked-up") {
      return res.status(400).json({
        success: false,
        message: "Order must be picked up before verifying delivery"
      });
    }

    if (order.secretCode !== secretCode) {
      return res.status(400).json({
        success: false,
        message: "Invalid secret code"
      });
    }

    const expectedAmount = order.cashOnDelivery > 0
      ? order.cashOnDelivery
      : Math.max((order.finalAmount || order.total || 0) - (order.walletDeduction || 0), 0);

    if (order.paymentMethod === "cod") {
      if (!paidAmount) {
        return res.status(400).json({
          success: false,
          message: "Payment amount is required for COD orders"
        });
      }

      const paid = parseFloat(paidAmount);
      const expected = parseFloat(expectedAmount);
      if (Math.abs(paid - expected) > 0.01) {
        return res.status(400).json({
          success: false,
          message: `Payment amount mismatch. Expected: ₹${expectedAmount}, Received: ₹${paidAmount}`,
          data: {
            expectedAmount,
            receivedAmount: paidAmount,
            difference: Math.abs(expected - paid)
          }
        });
      }

      order.cashOnDelivery = parseFloat(paidAmount);
      order.driverMarkedPaid = true;
      order.paymentStatus = "paid";
    }

    if (order.paymentMethod === "online") {
      order.driverMarkedPaid = true;
    }

    order.isSecretCodeVerified = true;

    await order.save();

    res.status(200).json({
      success: true,
      message: "Secret code verified and payment confirmed successfully",
      data: {
        orderId: order.orderId,
        orderCustomId: order.orderId,
        isSecretCodeVerified: true,
        driverMarkedPaid: true,
        paymentStatus: order.paymentStatus,
        paymentMethod: order.paymentMethod,
        paidAmount: order.paymentMethod === "cod" ? paidAmount : 0,
        finalAmount: order.finalAmount,
        total: order.finalAmount,
        orderValue: order.finalAmount,
        amountToCollect: expectedAmount,
        paymentNote: order.paymentMethod === "cod"
          ? `Customer paid ₹${paidAmount} cash to driver`
          : "Payment already completed online"
      }
    });
  } catch (error) {
    console.error("Error verifying secret code and payment:", error);
    res.status(500).json({
      success: false,
      message: "Internal Server Error"
    });
  }
};

exports.markOrderDelivered = async (req, res) => {
  try {
    const { orderId } = req.params;
    const driver = await Driver.findById(req.driver.driverId);
    if (!driver) {
      return res.status(404).json({ success: false, message: "Driver not found" });
    }

    const order = await findOrderByIdOrCustomId(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (order.driver?.toString() !== driver._id.toString()) {
      return res.status(403).json({ success: false, message: "You are not assigned to this order" });
    }

    if (order.status !== "picked-up") {
      return res.status(400).json({
        success: false,
        message: "Order must be picked up before marking delivered"
      });
    }

    if (!order.isSecretCodeVerified) {
      return res.status(400).json({
        success: false,
        message: "Secret code must be verified before marking as delivered"
      });
    }

    const prevDeliverStatus = order.status;
    // Only one request can move the order picked-up -> delivered, so a double
    // tap can't credit the driver twice.
    const delivered = await Order.findOneAndUpdate(
      { _id: order._id, driver: driver._id, status: "picked-up", isSecretCodeVerified: true },
      { $set: { status: "delivered", paymentStatus: "paid", deliveredAt: new Date() } },
      { new: true }
    );
    if (!delivered) {
      return res.status(409).json({ success: false, message: "Order was already marked delivered" });
    }
    order.status = delivered.status;
    order.paymentStatus = delivered.paymentStatus;
    order.deliveredAt = delivered.deliveredAt;

    try {
      const { recordOrderTimeline } = require('../../utils/erpHooks');
      await recordOrderTimeline({
        orderId: order._id,
        status: 'delivered',
        previousStatus: prevDeliverStatus,
        changedBy: { role: 'driver', id: req.driver?._id || null, name: req.driver?.name || 'Driver' },
        note: 'Order delivered by driver',
      });
    } catch (erpErr) {
      console.error('ERP hook error (driver deliver):', erpErr.message);
    }

    notifyWhatsappOrderStatus(order, "delivered");

    if (order.user) {
      await sendTemplatedNotification(
        order.user,
        'order_delivered',
        { orderId: order.orderId },
        "order",
        order._id,
        { orderId: order.orderId, status: order.status }
      );
    }

    // Legacy orders accepted before driverPayout was tracked fall back to a
    // fresh calculation (best effort — distance may be unavailable).
    const deliveryEarning = order.driverPayout ?? await calculateDriverPayout(getOrderDistanceKm(order));
    const alreadyCredited = await DriverEarning.findOne({ order: order._id, type: 'delivery' });
    if (alreadyCredited) {
      return res.status(200).json({
        success: true,
        message: "Order delivered successfully.",
        data: { orderId: order._id, orderCustomId: order.orderId, status: order.status }
      });
    }
    const driverEarning = new DriverEarning({
      driver: driver._id,
      order: order._id,
      orderId: order.orderId,
      amount: deliveryEarning,
      type: 'delivery',
      description: 'Delivery completed',
      customerAddress: order.shippingAddress,
      status: 'earned',
      transactionDate: new Date()
    });

    await driverEarning.save();

    // Atomic increments, so concurrent writes to the driver can't lose money.
    const updatedDriver = await Driver.findByIdAndUpdate(
      driver._id,
      {
        $inc: {
          'earnings.totalEarnings': deliveryEarning,
          'earnings.currentBalance': deliveryEarning,
          'earnings.pendingPayout': deliveryEarning,
          'earnings.todayEarnings': deliveryEarning,
          'deliveryStats.totalOrders': 1,
          'deliveryStats.completedOrders': 1
        }
      },
      { new: true }
    );
    // Free the driver (only if this was their current order).
    await require('../../utils/driverAssignment').releaseDriverFromOrder(driver._id, order._id);
    driver.earnings = updatedDriver?.earnings || driver.earnings;

    res.status(200).json({
      success: true,
      message: "Order delivered successfully. Earnings added to wallet.",
      data: {
        orderId: order._id,
        orderCustomId: order.orderId,
        status: order.status,
        driverEarnings: {
          added: deliveryEarning,
          currentBalance: driver.earnings.currentBalance,
          totalEarnings: driver.earnings.totalEarnings,
          earningId: driverEarning._id
        }
      }
    });
  } catch (error) {
    console.error("Error marking delivered:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

exports.getAvailability = async (req, res) => {
  try {
    const driver = await Driver.findById(req.driver.driverId);
    if (!driver) {
      return res.status(404).json({ success: false, message: "Driver not found" });
    }

    res.status(200).json({
      success: true,
      data: {
        driverId: driver._id,
        availability: driver.workInfo.availability,
      },
    });
  } catch (error) {
    console.error("Error fetching driver availability:", error);
    res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
};

exports.getOngoingOrders = async (req, res) => {
  try {
    const driver = await Driver.findById(req.driver.driverId);
    if (!driver) {
      return res.status(404).json({ success: false, message: "Driver not found" });
    }

    const ongoingOrders = await Order.find({
      driver: driver._id,
      status: { $in: ["accepted", "picked-up"] }
    })
      .populate("user", "name email phone")
      .populate({
        path: "seller",
        select: "name businessName phone shop",
        populate: { path: "shop", select: "shopName address contactPhone" }
      })
      .populate({
        path: "items.product",
        select: "name shop",
        populate: { path: "shop", select: "shopName address contactPhone" }
      })
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      count: ongoingOrders.length,
      data: formatOrdersAmounts(ongoingOrders)
    });
  } catch (error) {
    console.error("Error fetching ongoing orders:", error);
    res.status(500).json({
      success: false,
      message: "Internal Server Error"
    });
  }
};

exports.getWalletDetails = async (req, res) => {
  try {
    const driver = await Driver.findById(req.driver.driverId).select("earnings personalInfo.name");
    if (!driver) {
      return res.status(404).json({ success: false, message: "Driver not found" });
    }

    res.status(200).json({
      success: true,
      data: {
        name: driver.personalInfo.name,
        totalEarnings: driver.earnings.totalEarnings,
        currentBalance: driver.earnings.currentBalance,
        pendingPayout: driver.earnings.pendingPayout,
        todayEarnings: driver.earnings.todayEarnings,
        weeklyEarnings: driver.earnings.weeklyEarnings,
        monthlyEarnings: driver.earnings.monthlyEarnings
      }
    });
  } catch (error) {
    console.error("Error fetching wallet details:", error);
    res.status(500).json({
      success: false,
      message: "Internal Server Error"
    });
  }
};


exports.checkOrderPlaced = async (req, res) => {
  try {
    const { orderId } = req.params;
    const mongoose = require('mongoose');

    const query = mongoose.Types.ObjectId.isValid(orderId)
      ? { $or: [{ _id: orderId }, { orderId: orderId }] }
      : { orderId: orderId };

    const order = await Order.findOne(query)
      .select("orderId status user finalAmount paymentStatus createdAt");

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
        placed: false,
      });
    }

    res.status(200).json({
      success: true,
      placed: true,
      message: "Order found",
      data: {
        orderId: order.orderId || order._id,
        status: order.status,
        paymentStatus: order.paymentStatus,
        finalAmount: order.finalAmount,
        total: order.finalAmount,
        orderValue: order.finalAmount,
        createdAt: order.createdAt,
      }
    });

  } catch (error) {
    console.error("Error checking order:", error);
    res.status(500).json({
      success: false,
      message: "Internal Server Error"
    });
  }
};

exports.getDriverPayouts = async (req, res) => {
  try {
    const {
      driverId,
      status,
      startDate,
      endDate,
      page = 1,
      limit = 10,
      view = 'detailed'
    } = req.query;

    const filter = {};

    if (driverId) filter.driver = driverId;
    if (status) filter.status = status;
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) filter.createdAt.$lte = new Date(endDate);
    }

    const skip = (page - 1) * limit;

    if (view === 'aggregated') {
      const aggregatedData = await DriverPayout.aggregate([
        { $match: filter },

        {
          $lookup: {
            from: "drivers",
            localField: "driver",
            foreignField: "_id",
            as: "driverInfo"
          }
        },
        { $unwind: { path: "$driverInfo", preserveNullAndEmptyArrays: true } },

        {
          $group: {
            _id: "$driver",
            driverId: { $first: "$driver" },
            driverName: { $first: "$driverInfo.name" },
            driverEmail: { $first: "$driverInfo.email" },
            driverPhone: { $first: "$driverInfo.phone" },
            vehicleNumber: { $first: "$driverInfo.vehicleNumber" },
            totalAmount: { $sum: "$totalAmount" },
            totalOrders: { $sum: "$numberOfOrders" },
            pendingOrders: {
              $sum: { $cond: [{ $eq: ["$status", "pending"] }, "$numberOfOrders", 0] }
            },
            paidOrders: {
              $sum: { $cond: [{ $eq: ["$status", "paid"] }, "$numberOfOrders", 0] }
            },
            pendingAmount: {
              $sum: { $cond: [{ $eq: ["$status", "pending"] }, "$totalAmount", 0] }
            },
            paidAmount: {
              $sum: { $cond: [{ $eq: ["$status", "paid"] }, "$totalAmount", 0] }
            }
          }
        },
        {
          $addFields: {
            driverName: {
              $ifNull: ["$driverName", "Driver"]
            },
            driverEmail: {
              $ifNull: ["$driverEmail", ""]
            },
            driverPhone: {
              $ifNull: ["$driverPhone", ""]
            },
            vehicleNumber: {
              $ifNull: ["$vehicleNumber", ""]
            }
          }
        },
        { $sort: { totalAmount: -1 } },
        { $skip: skip },
        { $limit: parseInt(limit) }
      ]);
      const totalGroups = await DriverPayout.aggregate([
        { $match: filter },
        { $group: { _id: "$driver" } },
        { $count: "total" }
      ]);

      const total = totalGroups.length > 0 ? totalGroups[0].total : 0;

      res.json({
        payouts: aggregatedData,
        view: 'aggregated',
        pagination: {
          total,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(total / limit)
        }
      });

    } else {
      const payouts = await DriverPayout.find(filter)
        .populate('driver', 'name email phone vehicleNumber')
        .populate('processedBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit));

      const total = await DriverPayout.countDocuments(filter);

      res.json({
        payouts,
        view: 'detailed',
        pagination: {
          total,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(total / limit)
        }
      });
    }
  } catch (error) {
    console.error('Error in getDriverPayouts:', error);
    res.status(500).json({
      error: error.message,
      success: false
    });
  }
};

exports.getDriverDetails = async (req, res) => {
  try {
    const { driverId } = req.params;

    const driver = await Driver.findById(driverId).select('name email phone vehicleNumber');

    const earnings = await DriverEarning.find({ driver: driverId })
      .populate('order', 'orderId')
      .sort({ createdAt: -1 });

    const totalPendingEarnings = earnings
      .filter(e => e.status === 'earned')
      .reduce((sum, e) => sum + e.amount, 0);

    const totalPaidEarnings = earnings
      .filter(e => e.status === 'paid')
      .reduce((sum, e) => sum + e.amount, 0);

    const totalEarnings = earnings.reduce((sum, e) => sum + e.amount, 0);

    res.json({
      success: true,
      data: {
        driver,
        earnings,
        totalPendingEarnings,
        totalPaidEarnings,
        totalEarnings,
        earningCount: earnings.length,
        summary: {
          perOrderAmount: 18,
          totalOrders: earnings.length,
          totalAmount: totalEarnings
        }
      }
    });

  } catch (error) {
    console.error('Error in getDriverDetails:', error);
    res.status(500).json({
      error: error.message,
      success: false
    });
  }
};

exports.processBulkDriverPayout = async (req, res) => {
  try {
    const { driverId } = req.params;
    const { status, paymentMethod, transactionId, remarks } = req.body;

    if (!driverId) {
      return res.status(400).json({ error: 'Driver ID is required' });
    }

    const result = await DriverPayout.updateMany(
      {
        driver: driverId,
        status: 'pending'
      },
      {
        $set: {
          status: status || 'paid',
          payoutMethod: paymentMethod,
          transactionId,
          notes: remarks,
          paidAt: new Date(),
          processedBy: req.user._id
        }
      }
    );

    res.json({
      success: true,
      message: `Updated ${result.modifiedCount} payout batches`,
      processedCount: result.modifiedCount
    });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.sendConfirmationOtp = async (req, res) => {
  try {
    const { orderId } = req.body;

    if (!orderId) {
      return res.status(400).json({ success: false, message: "Order ID is required" });
    }

    const query = {
      $or: [
        { orderId: orderId }
      ]
    };

    const mongoose = require('mongoose');
    if (mongoose.Types.ObjectId.isValid(orderId)) {
      query.$or.push({ _id: orderId });
    }

    const order = await Order.findOne(query).populate('user');

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const driverId = req.driver.driverId;
    if (order.driver && order.driver.toString() !== driverId) {
      return res.status(403).json({ success: false, message: "You are not assigned to this order" });
    }

    let secretCode = order.secretCode;
    if (!secretCode) {
      secretCode = Math.floor(100000 + Math.random() * 900000).toString();
      order.secretCode = secretCode;
      await order.save();
    }

    if (order.user) {
      await sendTemplatedNotification(
        order.user._id,
        'delivery_otp',
        { secretCode, orderId: order.orderId },
        "order",
        order._id,
        { secretCode, orderId: order.orderId }
      );
    }

    res.status(200).json({
      success: true,
      message: "Confirmation OTP sent successfully"
    });

  } catch (error) {
    console.error("Error sending confirmation OTP:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};


exports.declineOrder = async (req, res) => {
  try {
    const { orderId } = req.params;
    const driverId = String(req.driver.driverId);

    const { recordDecline, serverLog } = require('../../socketManager');
    recordDecline(orderId, driverId);
    serverLog(`Driver ${driverId} DECLINED order ${orderId} via HTTP`, 'warn');

    res.status(200).json({ success: true, message: 'Order declined' });
  } catch (error) {
    console.error('Error declining order:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};

exports.updateFcmToken = async (req, res) => {
  try {
    const { fcmToken } = req.body;
    if (!fcmToken) {
      return res.status(400).json({ success: false, message: 'fcmToken is required' });
    }

    await Driver.findByIdAndUpdate(req.driver.driverId, { 'auth.fcmToken': fcmToken });

    res.status(200).json({ success: true, message: 'FCM token updated' });
  } catch (error) {
    console.error('Error updating FCM token:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};

exports.getMyPayouts = async (req, res) => {
  try {
    const driverId = req.driver.driverId;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    const earnings = await DriverEarning.find({ driver: driverId })
      .sort({ transactionDate: -1 })
      .skip(skip)
      .limit(limit);

    const total = await DriverEarning.countDocuments({ driver: driverId });

    res.status(200).json({
      success: true,
      count: earnings.length,
      total,
      totalPages: Math.ceil(total / limit),
      currentPage: page,
      data: earnings
    });
  } catch (error) {
    console.error("Error fetching my payouts:", error);
    res.status(500).json({
      success: false,
      message: "Internal Server Error"
    });
  }
};

exports.updateDriverLocation = async (req, res) => {
  try {
    const { lat, lng } = req.body;

    if (!lat || !lng) {
      return res.status(400).json({ success: false, message: "lat and lng are required" });
    }

    const driver = await Driver.findById(req.driver.driverId);
    if (!driver) {
      return res.status(404).json({ success: false, message: "Driver not found" });
    }

    driver.workInfo.currentLocation.coordinates.lat = lat;
    driver.workInfo.currentLocation.coordinates.lng = lng;
    driver.workInfo.currentLocation.lastUpdated = new Date();
    await driver.save();

    // Broadcast to customers tracking the driver's current order
    const currentOrderObjectId = driver.workInfo.currentOrder;
    if (currentOrderObjectId) {
      const io = getIo();
      if (io) {
        // Look up human-readable orderId so the room key matches what Flutter uses
        const currentOrder = await Order.findById(currentOrderObjectId).select('orderId').lean();
        if (currentOrder?.orderId) {
          io.to(`order_${currentOrder.orderId}`).emit('driver_location', {
            driverId: String(driver._id),
            orderId: currentOrder.orderId,
            lat,
            lng,
            timestamp: Date.now(),
          });
        }
      }
    }

    res.status(200).json({
      success: true,
      message: "Location updated",
      data: { lat, lng },
    });
  } catch (error) {
    console.error("Error updating driver location:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};
