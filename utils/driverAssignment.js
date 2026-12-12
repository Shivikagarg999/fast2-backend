// Keeps a driver's "current order" in step with the order itself.
//
// A driver is busy ("on-delivery", currentOrder set) from accepting an order
// until it is delivered. If the order is cancelled or completed some other way
// (admin, seller panel, ERP), the driver must be freed, otherwise they can't
// accept anything new.

const CLOSED_STATUSES = new Set(['cancelled', 'delivered']);

// Frees `driverId` if (and only if) their current order is `orderId`.
const releaseDriverFromOrder = async (driverId, orderId) => {
  if (!driverId || !orderId) return;
  const Driver = require('../models/driver');
  const driver = (driverId._id || driverId);
  await Driver.updateOne(
    { _id: driver, 'workInfo.currentOrder': orderId, 'workInfo.availability': 'on-delivery' },
    { $set: { 'workInfo.currentOrder': null, 'workInfo.availability': 'online' } }
  );
  await Driver.updateOne(
    { _id: driver, 'workInfo.currentOrder': orderId },
    { $set: { 'workInfo.currentOrder': null } }
  );
};

// Called from the Order model after any save/update. Never throws.
const syncDriverForOrder = async (order) => {
  try {
    if (!order?.driver || !CLOSED_STATUSES.has(order.status)) return;
    await releaseDriverFromOrder(order.driver, order._id);
  } catch (error) {
    console.error(`Driver release failed for order ${order?._id}:`, error.message);
  }
};

module.exports = { releaseDriverFromOrder, syncDriverForOrder, CLOSED_STATUSES };
