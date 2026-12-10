const mongoose = require('mongoose');
const Razorpay = require('razorpay');
const ReturnRequest = require('../../models/returnRequest');
const Order = require('../../models/order');
const User = require('../../models/user');
const { recordOrderTimeline, restoreOrderStock } = require('../../utils/erpHooks');

function getRazorpayClient() {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    return null;
  }
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
}

function buildSellerScope(erpUser) {
  if (erpUser.role !== 'seller') return {};
  return { seller: erpUser.sellerId };
}

exports.getReturns = async (req, res) => {
  try {
    const { page = 1, limit = 20, status } = req.query;
    const filter = { ...buildSellerScope(req.erpUser) };
    if (status && status !== 'all') {
      filter.status = status;
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [returns, total] = await Promise.all([
      ReturnRequest.find(filter)
        .populate('order', 'orderId finalAmount paymentMethod paymentStatus status razorpayPaymentId')
        .populate('user', 'name phone email')
        .populate('items.product', 'name images price')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      ReturnRequest.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      returns,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (err) {
    console.error('ERP getReturns error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load return requests', error: err.message });
  }
};

exports.createReturn = async (req, res) => {
  try {
    const { orderId, items, reason, images = [], refundAmount, refundMethod = 'original' } = req.body || {};
    if (!orderId || !reason) {
      return res.status(400).json({ success: false, message: 'orderId and reason are required' });
    }

    const scope = buildSellerScope(req.erpUser);
    const query = mongoose.Types.ObjectId.isValid(orderId)
      ? { _id: orderId, ...scope }
      : { orderId, ...scope };

    const order = await Order.findOne(query).populate('seller', 'shop');
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const returnItems = Array.isArray(items) && items.length > 0
      ? items
      : order.items.map((it) => ({ product: it.product, quantity: it.quantity, reason }));

    const computedRefund = refundAmount !== undefined
      ? Number(refundAmount)
      : Number(order.finalAmount || 0);

    const created = await ReturnRequest.create({
      order: order._id,
      user: order.user,
      seller: order.seller?._id || order.seller || null,
      shop: order.seller?.shop || null,
      items: returnItems,
      reason,
      images: Array.isArray(images) ? images : [],
      status: 'requested',
      refundAmount: computedRefund,
      refundMethod,
    });

    const prevStatus = order.status;
    await Order.updateOne({ _id: order._id }, { $set: { status: 'return_requested' } });
    await recordOrderTimeline({
      orderId: order._id,
      status: 'return_requested',
      previousStatus: prevStatus,
      changedBy: { role: req.erpUser.role, id: req.erpUser.id, name: req.erpUser.name },
      note: `Return requested: ${reason}`,
    });

    return res.status(201).json({ success: true, message: 'Return request created', returnRequest: created });
  } catch (err) {
    console.error('ERP createReturn error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create return request', error: err.message });
  }
};

exports.getReturnDetail = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid return request ID' });
    }

    const filter = { _id: id, ...buildSellerScope(req.erpUser) };
    const doc = await ReturnRequest.findOne(filter)
      .populate({
        path: 'order',
        populate: [
          { path: 'user', select: 'name phone email' },
          { path: 'seller', select: 'name businessName shop', populate: { path: 'shop', select: 'shopName' } },
        ],
      })
      .populate('user', 'name phone email')
      .populate('items.product', 'name images price')
      .populate('processedBy', 'name email')
      .lean();

    if (!doc) {
      return res.status(404).json({ success: false, message: 'Return request not found' });
    }

    return res.json({ success: true, returnRequest: doc });
  } catch (err) {
    console.error('ERP getReturnDetail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load return request', error: err.message });
  }
};

exports.approveReturn = async (req, res) => {
  try {
    const { id } = req.params;
    const { refundMethod, refundAmount, adminNote, restockItems = true } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid return request ID' });
    }

    const returnReq = await ReturnRequest.findById(id);
    if (!returnReq) {
      return res.status(404).json({ success: false, message: 'Return request not found' });
    }
    if (['refunded', 'rejected'].includes(returnReq.status)) {
      return res.status(400).json({ success: false, message: `Return is already ${returnReq.status}` });
    }

    const order = await Order.findById(returnReq.order);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Associated order not found' });
    }

    const finalRefundAmount = refundAmount !== undefined
      ? Math.max(0, Number(refundAmount))
      : Number(returnReq.refundAmount || order.finalAmount || 0);
    const method = refundMethod || returnReq.refundMethod || 'original';

    let refundId = null;
    let nextReturnStatus = 'approved';

    if (finalRefundAmount > 0) {
      if (method === 'original' && order.razorpayPaymentId) {
        const rzp = getRazorpayClient();
        if (rzp) {
          try {
            const rzpRefund = await rzp.payments.refund(order.razorpayPaymentId, {
              amount: Math.round(finalRefundAmount * 100),
              notes: { returnRequestId: String(returnReq._id), orderId: order.orderId || String(order._id) },
            });
            refundId = rzpRefund?.id || null;
            nextReturnStatus = 'refunded';
          } catch (rzpErr) {
            console.error('Razorpay refund error:', rzpErr);
            return res.status(502).json({
              success: false,
              message: rzpErr?.error?.description || rzpErr.message || 'Razorpay refund failed',
            });
          }
        } else {
          // Razorpay keys not configured in env — mark as refunded locally with manual reference
          refundId = `MANUAL-RFD-${Date.now()}`;
          nextReturnStatus = 'refunded';
        }
      } else if (method === 'wallet') {
        await User.updateOne(
          { _id: order.user },
          { $inc: { wallet: finalRefundAmount } }
        ).catch(() => null);
        refundId = `WALLET-RFD-${Date.now()}`;
        nextReturnStatus = 'refunded';
      } else {
        refundId = `MANUAL-RFD-${Date.now()}`;
        nextReturnStatus = 'refunded';
      }
    }

    returnReq.status = nextReturnStatus;
    returnReq.refundAmount = finalRefundAmount;
    returnReq.refundMethod = method;
    returnReq.refundId = refundId;
    returnReq.adminNote = adminNote || returnReq.adminNote;
    returnReq.processedBy = req.erpUser.id;
    returnReq.processedAt = new Date();
    await returnReq.save();

    const prevOrderStatus = order.status;
    const nextOrderStatus = nextReturnStatus === 'refunded' ? 'refunded' : 'returned';
    await Order.updateOne(
      { _id: order._id },
      {
        $set: {
          status: nextOrderStatus,
          paymentStatus: nextReturnStatus === 'refunded' ? 'refunded' : order.paymentStatus,
          refundAmount: finalRefundAmount,
          refundStatus: nextReturnStatus === 'refunded' ? 'processed' : 'pending',
          refundId: refundId || order.refundId,
          refundedAt: nextReturnStatus === 'refunded' ? new Date() : order.refundedAt,
        },
      }
    );

    await recordOrderTimeline({
      orderId: order._id,
      status: nextOrderStatus,
      previousStatus: prevOrderStatus,
      changedBy: { role: req.erpUser.role, id: req.erpUser.id, name: req.erpUser.name },
      note: adminNote || `Return approved & ${nextReturnStatus} (₹${finalRefundAmount} via ${method})`,
    });

    if (restockItems) {
      await restoreOrderStock({
        items: returnReq.items,
        orderId: order._id,
        changeType: 'return',
        changeReason: `Return approved for order ${order.orderId || order._id}`,
        changedBy: { role: req.erpUser.role, id: req.erpUser.id, name: req.erpUser.name },
      });
    }

    return res.json({
      success: true,
      message: `Return approved and marked as ${nextReturnStatus}`,
      returnRequest: returnReq,
    });
  } catch (err) {
    console.error('ERP approveReturn error:', err);
    return res.status(500).json({ success: false, message: 'Failed to approve return', error: err.message });
  }
};

exports.rejectReturn = async (req, res) => {
  try {
    const { id } = req.params;
    const { adminNote } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid return request ID' });
    }

    const returnReq = await ReturnRequest.findById(id);
    if (!returnReq) {
      return res.status(404).json({ success: false, message: 'Return request not found' });
    }

    returnReq.status = 'rejected';
    returnReq.adminNote = adminNote || 'Rejected by admin';
    returnReq.processedBy = req.erpUser.id;
    returnReq.processedAt = new Date();
    await returnReq.save();

    await recordOrderTimeline({
      orderId: returnReq.order,
      status: 'delivered',
      previousStatus: 'return_requested',
      changedBy: { role: req.erpUser.role, id: req.erpUser.id, name: req.erpUser.name },
      note: `Return rejected: ${returnReq.adminNote}`,
    });

    return res.json({
      success: true,
      message: 'Return request rejected',
      returnRequest: returnReq,
    });
  } catch (err) {
    console.error('ERP rejectReturn error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reject return', error: err.message });
  }
};
