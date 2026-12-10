const Product = require('../models/product');
const StockLog = require('../models/stockLog');
const OrderTimeline = require('../models/orderTimeline');

/**
 * Safely records an OrderTimeline entry without breaking the caller on transient errors.
 */
async function recordOrderTimeline({ orderId, status, previousStatus = '', changedBy = {}, note = '', session = null }) {
  try {
    if (!orderId || !status) return null;
    const doc = {
      order: orderId,
      status,
      previousStatus: previousStatus || '',
      changedBy: {
        role: changedBy.role || 'system',
        id: changedBy.id || null,
        name: changedBy.name || '',
      },
      note: note || '',
    };
    if (session) {
      const created = await OrderTimeline.create([doc], { session });
      return created[0];
    }
    return await OrderTimeline.create(doc);
  } catch (err) {
    console.error('[ERP Hook] recordOrderTimeline error:', err.message);
    return null;
  }
}

/**
 * Adjusts product stock by delta (negative to decrement, positive to increment)
 * and creates a StockLog audit entry. Uses optional Mongoose session for transactional safety.
 */
async function adjustStockWithLog({
  productId,
  delta,
  changeType,
  changeReason = '',
  orderId = null,
  changedBy = {},
  session = null,
}) {
  if (!productId || !Number.isFinite(Number(delta)) || Number(delta) === 0) {
    return null;
  }

  const numericDelta = Number(delta);
  const query = Product.findById(productId);
  if (session) query.session(session);
  const product = await query;

  if (!product) return null;

  const previousQuantity = Number(product.quantity || 0);
  const newQuantity = Math.max(0, previousQuantity + numericDelta);
  const nextStatus = newQuantity <= 0 ? 'out-of-stock' : 'in-stock';

  await Product.updateOne(
    { _id: product._id },
    {
      $set: {
        quantity: newQuantity,
        stockStatus: nextStatus,
      },
    },
    session ? { session } : {}
  );

  const logDoc = {
    product: product._id,
    shop: product.shop || null,
    seller: product.seller || null,
    previousQuantity,
    newQuantity,
    delta: newQuantity - previousQuantity,
    changeType,
    changeReason,
    orderId: orderId || null,
    changedBy: {
      role: changedBy.role || 'system',
      id: changedBy.id || null,
      name: changedBy.name || '',
    },
  };

  if (session) {
    const [created] = await StockLog.create([logDoc], { session });
    return created;
  }
  return await StockLog.create(logDoc);
}

/**
 * Deducts stock for all items in an order (safe fallback if session transactions are not supported on standalone Mongo).
 */
async function deductOrderStock({ items = [], orderId, changedBy = {}, session = null }) {
  for (const item of items) {
    const qty = Number(item.quantity || 0);
    if (qty > 0 && item.product) {
      await adjustStockWithLog({
        productId: item.product,
        delta: -qty,
        changeType: 'order_placed',
        changeReason: 'Order placed',
        orderId,
        changedBy,
        session,
      });
    }
  }
}

/**
 * Restores stock for all items in a cancelled or returned order.
 */
async function restoreOrderStock({ items = [], orderId, changeType = 'order_cancelled', changeReason = 'Order cancelled', changedBy = {}, session = null }) {
  for (const item of items) {
    const qty = Number(item.quantity || 0);
    if (qty > 0 && item.product) {
      await adjustStockWithLog({
        productId: item.product,
        delta: qty,
        changeType,
        changeReason,
        orderId,
        changedBy,
        session,
      });
    }
  }
}

module.exports = {
  recordOrderTimeline,
  adjustStockWithLog,
  deductOrderStock,
  restoreOrderStock,
};
