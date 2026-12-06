const WhatsappOrder = require("../models/whatsappOrder");
const whatsappService = require("./whatsappService");

// Customer-facing copy for each order status an admin or driver can set.
// A status missing here simply sends no WhatsApp update.
const STATUS_MESSAGES = {
  confirmed: (o) =>
    `✅ *Order Confirmed* — #${o.orderId}\n\nYour order is confirmed and is being prepared with care. 🛒`,
  accepted: (o) =>
    `🛵 *Order Accepted* — #${o.orderId}\n\nA delivery partner has accepted your order and is heading to pick it up.`,
  "picked-up": (o) =>
    `🚀 *Out for Delivery* — #${o.orderId}\n\nYour order is on its way! Expected in 20–45 minutes.`,
  delivered: (o) =>
    `🎉 *Delivered* — #${o.orderId}\n\nYour order has been delivered. Thank you for shopping with GMKart.com! 💚`,
  cancelled: (o) =>
    `❌ *Order Cancelled* — #${o.orderId}\n\nYour order has been cancelled. Reply to this message if you need any help.`,
};

// Statuses where the customer needs the delivery (secret) code handy — it is
// shared with the delivery partner at the door, so we repeat it when the order
// goes out for delivery.
const SHOW_SECRET_CODE = new Set(["picked-up"]);

// Sends a WhatsApp status update to the customer, but only for orders that were
// placed through the WhatsApp bot (i.e. a WhatsappOrder points at this Order).
// Never throws — a messaging failure must not block the status change itself.
const notifyWhatsappOrderStatus = async (order, status) => {
  try {
    if (!order || !status) return;
    if (!whatsappService.isConfigured()) return;

    const orderId = order._id || order;
    const whatsappOrder = await WhatsappOrder.findOne({ order: orderId }).lean();
    if (!whatsappOrder || !whatsappOrder.whatsappPhone) return; // not a WhatsApp order

    const build = STATUS_MESSAGES[status];
    if (!build) return;

    let body = build(order);

    if (SHOW_SECRET_CODE.has(status) && order.secretCode) {
      body +=
        `\n\n🔐 *Delivery Code: ${order.secretCode}*\n` +
        `Share this code with the delivery partner at the door to confirm delivery.`;
    }

    await whatsappService.sendText(whatsappOrder.whatsappPhone, body);
  } catch (error) {
    console.error("notifyWhatsappOrderStatus error:", error.message);
  }
};

module.exports = { notifyWhatsappOrderStatus };
