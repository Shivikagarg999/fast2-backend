const NotificationTemplate = require('../models/notificationTemplate');

const DEFAULT_TEMPLATES = [
  {
    key: 'cart_abandonment',
    category: 'retention',
    label: 'Cart Abandonment Reminder',
    description: 'Sent automatically when a customer adds items to their cart and does not place an order.',
    isEnabled: true,
    title: 'Your cart is waiting! 🛒',
    body: 'Hi {{name}}, you left items in your cart. Complete your order before they run out!',
    placeholders: ['name', 'itemCount'],
    whatsappEnabled: true,
    whatsappTemplateName: 'cart_abandonment_reminder_v2',
    whatsappLanguage: 'en_US',
    abandonAfterMinutes: 60,
    sweepWindowMinutes: 60,
    cooldownHours: 24
  },
  {
    key: 'winback',
    category: 'retention',
    label: 'Inactive Customer Win-Back',
    description: 'Sent to previous customers who have not ordered recently.',
    isEnabled: true,
    title: 'We miss you! 💛',
    body: "Hi {{name}}, it's been a while! Come back and enjoy fresh groceries delivered fast on GMKart.",
    placeholders: ['name'],
    whatsappEnabled: true,
    whatsappTemplateName: 'winback_reminder_v2',
    whatsappLanguage: 'en_US',
    inactiveAfterDays: 14,
    cooldownDays: 14
  },
  {
    key: 'welcome',
    category: 'account',
    label: 'Welcome Notification',
    description: 'Sent when a new customer registers on GMKart.',
    isEnabled: true,
    title: 'Welcome to GMKart!',
    body: 'Thanks for joining us. Check out our latest products!',
    placeholders: ['name']
  },
  {
    key: 'order_placed',
    category: 'order',
    label: 'Order Placed',
    description: 'Sent to customer immediately after placing an order.',
    isEnabled: true,
    title: 'Order Placed Successfully',
    body: 'Your order #{{orderId}} has been placed.',
    placeholders: ['orderId']
  },
  {
    key: 'order_confirmed',
    category: 'order',
    label: 'Order Confirmed',
    description: 'Sent when an order status is updated to confirmed.',
    isEnabled: true,
    title: 'Order Confirmed',
    body: 'Your order #{{orderId}} has been confirmed and is being packed.',
    placeholders: ['orderId']
  },
  {
    key: 'order_packed',
    category: 'order',
    label: 'Order Packed',
    description: 'Sent when an order status is updated to packed.',
    isEnabled: true,
    title: 'Order Packed',
    body: 'Good news! Your order #{{orderId}} is packed and ready.',
    placeholders: ['orderId']
  },
  {
    key: 'order_out_for_delivery',
    category: 'delivery',
    label: 'Out for Delivery',
    description: 'Sent when an order goes out for delivery.',
    isEnabled: true,
    title: 'Out for Delivery',
    body: 'Our partner is on their way with your order #{{orderId}}.',
    placeholders: ['orderId']
  },
  {
    key: 'order_delivered',
    category: 'delivery',
    label: 'Order Delivered',
    description: 'Sent to customer when an order is delivered.',
    isEnabled: true,
    title: 'Order Delivered',
    body: 'Your order #{{orderId}} has been delivered. Enjoy!',
    placeholders: ['orderId']
  },
  {
    key: 'order_cancelled',
    category: 'order',
    label: 'Order Cancelled',
    description: 'Sent when an order is cancelled.',
    isEnabled: true,
    title: 'Order Cancelled',
    body: 'Your order #{{orderId}} has been cancelled.',
    placeholders: ['orderId']
  },
  {
    key: 'order_status_default',
    category: 'order',
    label: 'Other Order Status Update',
    description: 'Fallback message for any other order status change.',
    isEnabled: true,
    title: 'Order Update',
    body: 'Your order #{{orderId}} is now {{status}}',
    placeholders: ['orderId', 'status']
  },
  {
    key: 'payment_success',
    category: 'payment',
    label: 'Payment Successful (Webhook)',
    description: 'Sent when online payment is confirmed via payment gateway webhook.',
    isEnabled: true,
    title: 'Payment Successful',
    body: 'We have received your payment for order #{{orderId}}.',
    placeholders: ['orderId']
  },
  {
    key: 'payment_verified',
    category: 'payment',
    label: 'Payment Verified (Checkout)',
    description: 'Sent when online payment is verified after checkout.',
    isEnabled: true,
    title: 'Payment Successful',
    body: 'Payment for order #{{orderId}} verified successfully.',
    placeholders: ['orderId']
  },
  {
    key: 'payment_failed',
    category: 'payment',
    label: 'Payment Failed',
    description: 'Sent to customer when online payment fails.',
    isEnabled: true,
    title: 'Payment Failed',
    body: 'Payment for order #{{orderId}} failed. Please try again.',
    placeholders: ['orderId']
  },
  {
    key: 'driver_assigned',
    category: 'delivery',
    label: 'Driver Assigned (Customer)',
    description: 'Sent to customer when a delivery partner is assigned to their order.',
    isEnabled: true,
    title: 'Driver Assigned',
    body: '{{driverName}} is picking up your order #{{orderId}}.',
    placeholders: ['driverName', 'orderId']
  },
  {
    key: 'delivery_otp',
    category: 'delivery',
    label: 'Delivery Confirmation Code',
    description: 'Sent to customer with the secret delivery verification OTP.',
    isEnabled: true,
    title: 'Delivery Confirmation Code',
    body: 'Your GMKart Delivery Code is {{secretCode}}. Please share this with the driver to receive your package.',
    placeholders: ['secretCode', 'orderId']
  },
  {
    key: 'driver_new_order',
    category: 'driver',
    label: 'Driver: New Order Available',
    description: 'Push notification sent to nearby online drivers for a new order.',
    isEnabled: true,
    title: 'New Order Available!',
    body: 'Order #{{orderId}} is ready for pickup near you.',
    placeholders: ['orderId']
  },
  {
    key: 'driver_order_taken',
    category: 'driver',
    label: 'Driver: Order Taken',
    description: 'Push notification sent to other drivers when an order is accepted.',
    isEnabled: true,
    title: 'Order Taken',
    body: 'Order #{{orderId}} has been accepted by another driver.',
    placeholders: ['orderId']
  }
];

const DEFAULT_MAP = new Map(DEFAULT_TEMPLATES.map((t) => [t.key, t]));
const CACHE_TTL_MS = 30 * 1000;
const templateCache = new Map();

const renderTemplateString = (template, vars = {}) =>
  String(template || '').replace(/\{\{(\w+)\}\}/g, (_, key) =>
    vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
  );

let seededPromise = null;

const getOrSeedTemplates = async () => {
  await Promise.all(
    DEFAULT_TEMPLATES.map((def) =>
      NotificationTemplate.updateOne(
        { key: def.key },
        { $setOnInsert: def },
        { upsert: true }
      )
    )
  );
  const docs = await NotificationTemplate.find({
    key: { $in: DEFAULT_TEMPLATES.map((t) => t.key) }
  }).lean();

  const orderIndex = new Map(DEFAULT_TEMPLATES.map((t, idx) => [t.key, idx]));
  docs.sort((a, b) => (orderIndex.get(a.key) ?? 999) - (orderIndex.get(b.key) ?? 999));

  const now = Date.now();
  for (const doc of docs) {
    templateCache.set(doc.key, { doc, expiresAt: now + CACHE_TTL_MS });
  }
  return docs;
};

const ensureSeededOnce = () => {
  if (!seededPromise) {
    seededPromise = getOrSeedTemplates().catch((err) => {
      seededPromise = null;
      throw err;
    });
  }
  return seededPromise;
};

const getTemplateByKey = async (key, { bypassCache = false } = {}) => {
  const cached = !bypassCache ? templateCache.get(key) : null;
  if (cached && cached.expiresAt > Date.now()) {
    return cached.doc;
  }

  const def = DEFAULT_MAP.get(key);
  try {
    let doc = await NotificationTemplate.findOne({ key }).lean();
    if (!doc && def) {
      await NotificationTemplate.updateOne({ key }, { $setOnInsert: def }, { upsert: true });
      doc = await NotificationTemplate.findOne({ key }).lean();
    }
    if (doc) {
      templateCache.set(key, { doc, expiresAt: Date.now() + CACHE_TTL_MS });
      return doc;
    }
  } catch (error) {
    console.error(`Failed to load notification template [${key}]:`, error.message);
  }

  return def || null;
};

const invalidateTemplateCache = (key) => {
  if (key) {
    templateCache.delete(key);
  } else {
    templateCache.clear();
  }
  seededPromise = null;
};

const resolveNotification = async (key, vars = {}, fallback = null) => {
  const doc = await getTemplateByKey(key);
  const source = doc || fallback || DEFAULT_MAP.get(key);
  if (!source) return null;

  return {
    isEnabled: source.isEnabled !== false,
    title: renderTemplateString(source.title, vars).slice(0, 120),
    body: renderTemplateString(source.body, vars).slice(0, 500),
    template: source
  };
};

module.exports = {
  DEFAULT_TEMPLATES,
  DEFAULT_MAP,
  renderTemplateString,
  getOrSeedTemplates,
  ensureSeededOnce,
  getTemplateByKey,
  invalidateTemplateCache,
  resolveNotification
};
