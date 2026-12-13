const Product = require("../../models/product");
const User = require("../../models/user");
const mongoose = require("mongoose");
const Order = require("../../models/order");
const WhatsappOrder = require("../../models/whatsappOrder");
const AppConfig = require("../../models/appConfig");
const Coupon = require("../../models/coupon");
const whatsappService = require("../../services/whatsappService");
const whatsappAi = require("../../services/whatsappAiService");
const { findOrCreateConversation, recordMessage, recordStatusUpdate } = require("../../services/whatsappConversationService");
const { calculateOrderPricing } = require("../../utils/orderPricing");
const { getActiveDiscounts, getEffectivePrice } = require("../../utils/discountHelper");
const { resolvePincode, geocodeAddress } = require("../../utils/mapbox");
const { resolveCustomerLocation, findUndeliverableProducts } = require("../../utils/shopDelivery");
const { getPincodeLocation, distanceKm } = require("../../utils/pincodeRadius");
const Razorpay = require("razorpay");

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET
});

const normalizeWaPhone = (waId) => {
  const digits = String(waId || "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 10) return digits;
  return digits;
};

const getOrCreateWhatsappUser = async (waId) => {
  const phone = normalizeWaPhone(waId);
  if (!phone) return null;

  return User.findOneAndUpdate(
    { phone },
    {
      $setOnInsert: {
        phone,
        name: "WhatsApp Customer",
        role: "user",
        isVerified: true
      }
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  ).select("_id");
};

const PINCODE_PROMPT =
  "Please share your 6-digit delivery pincode to check if these items are deliverable to your area (e.g. 474001):";

const NAME_PROMPT = "Please share your full name for the delivery (e.g. Rahul Sharma):";

const ADDRESS_PROMPT =
  "Please share your delivery address, one line each:\n\n" +
  "Address (house/flat no., street, locality)\nCity\nState\n\n" +
  "Example:\n12 MG Road, Sector 4\nGwalior\nMadhya Pradesh";

// Extracts a 6-digit Indian pincode from the customer's reply (accepts
// "474001", "474 001", or "pincode 474001").
const parsePincode = (text) => {
  const raw = String(text || "");
  const compact = raw.replace(/\s+/g, "");
  if (/^\d{6}$/.test(compact)) return compact;
  const match = raw.match(/\b(\d{6})\b/);
  return match ? match[1] : null;
};

const parseName = (text) => {
  const cleaned = String(text || "").trim().replace(/\s+/g, " ");
  if (cleaned.length < 2 || /^\d+$/.test(cleaned)) return null;
  return cleaned;
};

// Parses the customer's delivery address after pincode and name are collected.
// Supports the 3-line format from ADDRESS_PROMPT, an optional trailing pincode,
// or a shorter address reply when city/state were already resolved from the pincode.
const parseAddressDetails = (text, fallbackAddress = {}) => {
  const lines = String(text || "")
    .split(/\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (!lines.length) return null;

  let pinCode = fallbackAddress.pinCode || null;
  if (/^\d{6}$/.test(lines[lines.length - 1])) {
    pinCode = lines.pop();
  } else {
    const lastLineParts = lines[lines.length - 1].split(",").map((p) => p.trim()).filter(Boolean);
    if (lastLineParts.length > 1 && /^\d{6}$/.test(lastLineParts[lastLineParts.length - 1])) {
      pinCode = lastLineParts.pop();
      lines[lines.length - 1] = lastLineParts.join(", ");
    }
  }

  const name = fallbackAddress.name || "";
  if (!name || !pinCode || !/^\d{6}$/.test(pinCode) || !lines.length) return null;

  let addressLine = "";
  let city = fallbackAddress.city || "";
  let state = fallbackAddress.state || "";

  if (lines.length >= 3) {
    state = lines[lines.length - 1];
    city = lines[lines.length - 2];
    addressLine = lines.slice(0, lines.length - 2).join(", ");
  } else if (city && state) {
    addressLine = lines.join(", ");
  } else {
    const parts = lines.join(", ").split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 3) {
      state = parts[parts.length - 1];
      city = parts[parts.length - 2];
      addressLine = parts.slice(0, parts.length - 2).join(", ");
    } else if (parts.length === 2 && !city) {
      addressLine = parts[0];
      city = parts[1];
    } else {
      addressLine = parts.join(", ");
    }
  }

  if (!addressLine || !city || !state) return null;

  return { name, addressLine, city, state, pinCode };
};

const formatAddress = (address) =>
  `${address.name}\n${address.addressLine}, ${address.city}, ${address.state} - ${address.pinCode}`;

const formatMoney = (value) => {
  const n = Math.round((Number(value) || 0) * 100) / 100;
  return Number.isInteger(n) ? `${n}` : n.toFixed(2);
};

// Item lines the way the app cart shows them — selling price, with the MRP
// struck through (WhatsApp ~strike~) when the product is sold below it.
// Returns the MRP total too so the bill can show the product discount.
const buildItemLines = async (items) => {
  const products = await Product.find({ _id: { $in: items.map((i) => i.product) } })
    .select("name price oldPrice")
    .lean();
  const productMap = new Map(products.map((p) => [p._id.toString(), p]));

  let totalMRP = 0;
  const lines = items.map((i) => {
    const product = productMap.get(i.product.toString());
    const mrp = Math.max(Number(product?.oldPrice) || 0, Number(product?.price) || 0, i.price);
    totalMRP += mrp * i.quantity;
    const lineTotal = i.price * i.quantity;
    const mrpLine = mrp * i.quantity;
    const strike = mrpLine > lineTotal ? ` ~₹${formatMoney(mrpLine)}~` : "";
    return `${i.quantity} x ${product?.name || "Item"} — ₹${formatMoney(lineTotal)}${strike}`;
  });

  return { text: lines.join("\n"), totalMRP };
};

// Same breakdown as the app cart / invoice: MRP → product discount → item
// total → delivery (FREE when waived) → handling → GST → coupon → to pay,
// then a "You saved" line totalling every discount on the order.
const buildBillingText = (order, totalMRP = order.subtotal) => {
  const {
    subtotal, deliveryCharges, handlingCharge, totalGst,
    couponCode, couponDiscount, couponBenefitType, couponAppliedItems, finalAmount
  } = order;
  const productDiscount = Math.max(0, totalMRP - subtotal);

  const lines = ["*Bill Details*"];
  if (productDiscount > 0) {
    lines.push(`MRP Total: ₹${formatMoney(totalMRP)}`);
    lines.push(`Product Discount: -₹${formatMoney(productDiscount)}`);
  }
  lines.push(`Item Total: ₹${formatMoney(subtotal)}`);
  lines.push(`Delivery: ${deliveryCharges > 0 ? `₹${formatMoney(deliveryCharges)}` : "FREE"}`);
  if (handlingCharge > 0) lines.push(`Handling: ₹${formatMoney(handlingCharge)}`);
  if (totalGst > 0) lines.push(`GST: ₹${formatMoney(totalGst)}`);

  if (couponCode) {
    if (couponBenefitType === "free_quantity" && couponAppliedItems?.length) {
      // Freebie coupons add extra quantity instead of reducing the price.
      const freebies = couponAppliedItems.map((i) => `${i.benefitLabel} (${i.name})`).join(", ");
      lines.push(`Coupon (${couponCode}): ${freebies}`);
    } else if (couponDiscount > 0) {
      lines.push(`Coupon (${couponCode}): -₹${formatMoney(couponDiscount)}`);
    }
  }

  lines.push(`*To Pay: ₹${formatMoney(finalAmount)}*`);

  const totalSaved = productDiscount + (couponDiscount || 0);
  if (totalSaved > 0) lines.push(`You saved ₹${formatMoney(totalSaved)} on this order 🎉`);
  return lines.join("\n");
};

// Items + full bill, used for every message that shows the customer their bill.
const buildFullBill = async (order) => {
  const { text, totalMRP } = await buildItemLines(order.items);
  return `${text}\n\n${buildBillingText(order, totalMRP)}`;
};

// Sent once an order is actually confirmed — paid online, or COD accepted.
// paymentLabel: "Paid" | "COD".
const buildOrderConfirmedMessage = (order, paymentLabel) => {
  const date = new Date().toLocaleDateString("en-GB"); // DD/MM/YYYY
  return (
    `🎉 *ORDER CONFIRMED – GMKART.COM* 💚\n\n` +
    `Hello Dear Customer! 👋\n\n` +
    `Thank you for choosing GMKart.com! Your order is confirmed. ❤️\n\n` +
    `🧾 *ORDER DETAILS*\n` +
    `- 🆔 Order No.: #${order.orderId}\n` +
    `- 📅 Date: ${date}\n` +
    `- 💰 Amount: ₹${order.finalAmount}\n` +
    `- 💳 Payment: ${paymentLabel}\n` +
    `- ✅ Status: Confirmed\n\n` +
    (order.secretCode
      ? `🔐 *Delivery Code: ${order.secretCode}*\n` +
        `Share this code with our delivery partner at the door to confirm delivery. 🚪\n\n`
      : ``) +
    `🛒 Your order is being prepared with care.\n\n` +
    `🚀 *Delivery: 20–45 Minutes*\n\n` +
    `💡 *Save More!* Schedule your next delivery in advance through the *GMKart* App. 📅\n\n` +
    `Thank you for shopping with us!\n\n` +
    `💚 *GMKart.com – Shop Smart. Save More.*`
  );
};

exports.verifyWebhook = (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
};

// Best-effort preview text for the admin inbox, per inbound message type.
const previewForInbound = async (message) => {
  if (message.type === "order") {
    const items = message.order?.product_items || [];
    if (!items.length) return "🛒 Sent an empty order";

    // product_retailer_id is our Product _id — resolve names so the admin inbox
    // shows the real items, not just a count.
    const validIds = items.map((i) => i.product_retailer_id).filter((id) => /^[a-f0-9]{24}$/i.test(id || ""));
    let nameMap = new Map();
    if (validIds.length) {
      try {
        const products = await Product.find({ _id: { $in: validIds } }).select("name").lean();
        nameMap = new Map(products.map((p) => [p._id.toString(), p.name]));
      } catch (error) {
        console.error("Inbound order preview product lookup failed:", error.message);
      }
    }

    const lines = items.map((i) => {
      const name = nameMap.get(i.product_retailer_id) || `Item ${i.product_retailer_id}`;
      const qty = i.quantity || 1;
      const lineTotal = i.item_price != null ? ` — ₹${Math.round(i.item_price * qty)}` : "";
      return `• ${name} × ${qty}${lineTotal}`;
    });
    return `🛒 Sent an order (${items.length} item${items.length === 1 ? "" : "s"}):\n${lines.join("\n")}`;
  }
  if (message.type === "interactive") return message.interactive?.button_reply?.title || "Tapped a button";
  if (message.type === "button") return message.button?.text || "Tapped a template button";
  if (message.type === "text") return message.text?.body || "";
  if (message.type === "location") return `📍 Location: ${message.location?.latitude}, ${message.location?.longitude}`;
  return `[${message.type}]`;
};

// Case-insensitive match so we're not relying on a Meta-generated payload
// string we don't control — just what the button is labelled.
const isCatalogButtonText = (text) => /view\s*catalog/i.test(text || "");
const isApplyCouponButtonText = (text) => /apply\s*coupon/i.test(text || "");

// Keywords that let a customer bail out of a half-finished order flow and start
// over — important because a mis-read address/pincode can otherwise trap them
// in an "awaiting_*" state with no way out.
// Admin can override this from the AppConfig (customer) → whatsappWelcomeMessage
// field; unset = this fallback. Kept in a constant so there's a single place
// for the default text.
const DEFAULT_WHATSAPP_WELCOME = "Welcome to GMKart! 🛒 Tap below to browse products.";

const getWhatsappWelcomeMessage = async () => {
  try {
    const cfg = await AppConfig.findOne({ app: "customer" }).select("whatsappWelcomeMessage").lean();
    const msg = cfg?.whatsappWelcomeMessage?.trim();
    return msg || DEFAULT_WHATSAPP_WELCOME;
  } catch {
    return DEFAULT_WHATSAPP_WELCOME;
  }
};

const RESTART_KEYWORDS = new Set([
  "restart", "reset", "cancel", "start over", "start again", "startover",
  "menu", "main menu", "stop", "new order", "start", "hi", "hello", "hey"
]);

const isRestartCommand = (text) => RESTART_KEYWORDS.has((text || "").trim().toLowerCase());

// Fetches active coupons and sends a formatted list to the customer.
const sendActiveOffers = async (from) => {
  try {
    const now = new Date();
    const coupons = await Coupon.find({
      isActive: true,
      startDate: { $lte: now },
      endDate: { $gte: now }
    }).select("code description discountType discountValue minOrderAmount benefitType freebieRule").lean();

    if (!coupons.length) {
      await whatsappService.sendButtons(
        from,
        "Abhi koi active offer nahi hai 😔\n\nProducts browse karein — naye offers jaldi aayenge!",
        [{ id: "browse_catalog", title: "🛒 View Catalogue" }]
      );
      return;
    }

    let text = "🎉 *ACTIVE OFFERS* 🎉\n\n";
    for (const c of coupons) {
      let line = `🏷️ *${c.code}*`;
      if (c.description) line += ` — ${c.description}`;
      else if (c.benefitType === "free_quantity") line += " — Free item offer!";
      else if (c.discountType === "percentage") line += ` — ${c.discountValue}% OFF`;
      else if (c.discountType === "flat") line += ` — ₹${c.discountValue} OFF`;
      if (c.minOrderAmount) line += ` (min ₹${c.minOrderAmount})`;
      text += line + "\n";
    }
    text += "\nOrder place karte waqt coupon apply kar sakte hain! 👇";

    await whatsappService.sendButtons(
      from,
      text,
      [{ id: "browse_catalog", title: "🛒 Order Karein" }]
    );
  } catch (err) {
    console.error("sendActiveOffers error:", err);
    await whatsappService.sendButtons(
      from,
      "Offers load nahi ho paaye 😔 Please try again!",
      [{ id: "see_offers", title: "🎉 Retry" }]
    );
  }
};

// Abandons any in-progress (unpaid) WhatsApp order for this phone and shows a
// fresh start. Paid/confirmed orders are left untouched.
const handleRestart = async (from) => {
  await WhatsappOrder.updateMany(
    {
      whatsappPhone: from,
      status: {
        $in: [
          "awaiting_pincode", "awaiting_name", "awaiting_address",
          "awaiting_payment_method", "awaiting_coupon", "awaiting_location", "pending"
        ]
      }
    },
    { $set: { status: "cancelled" } }
  );

  await whatsappService.sendButtons(
    from,
    await getWhatsappWelcomeMessage(),
    [{ id: "browse_catalog", title: "View Catalog" }]
  );
};

exports.receiveWebhook = async (req, res) => {
  res.sendStatus(200);

  let replyTo = null;
  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;

    // Delivery receipts for messages we sent (sent/delivered/read/failed) —
    // this is the only way to catch a template that Meta "accepted" at send
    // time but never actually delivered (e.g. the recipient hasn't opted in).
    for (const statusUpdate of value?.statuses || []) {
      const errorMessage = statusUpdate.errors?.[0]?.title || statusUpdate.errors?.[0]?.message;
      await recordStatusUpdate(statusUpdate.id, statusUpdate.status, errorMessage);
      if (statusUpdate.status === "failed") {
        console.error(`WhatsApp delivery failed for ${statusUpdate.recipient_id}: ${errorMessage}`);
      }
    }

    const message = value?.messages?.[0];
    if (!message) return;
    const from = message.from;
    replyTo = from;
    const profileName = value?.contacts?.[0]?.profile?.name;

    const conversation = await findOrCreateConversation(from, profileName);
    await recordMessage(conversation, {
      direction: "in",
      sentBy: "customer",
      body: await previewForInbound(message),
      type: message.type
    });

    // An admin has taken this conversation over manually — the bot stays
    // quiet here until they hand it back, so replies don't collide.
    if (conversation.isBotPaused) return;

    if (message.type === "order") {
      await handleCartOrder(from, message.order);
      return;
    }

    // 📍 Shared location — used for the exact delivery distance.
    if (message.type === "location") {
      const awaitingLocation = await WhatsappOrder.findOne({ whatsappPhone: from, status: "awaiting_location" })
        .sort({ createdAt: -1 });
      if (awaitingLocation) {
        await handleLocationReply(awaitingLocation, message.location);
      } else {
        await whatsappService.sendButtons(
          from,
          "Location mil gayi 👍 Order karne ke liye catalogue se items cart me daalein.",
          [{ id: "browse_catalog", title: "🛒 View Catalogue" }]
        );
      }
      return;
    }

    if (message.type === "interactive") {
      const replyId = message.interactive?.button_reply?.id;
      if (replyId === "browse_catalog") {
        await whatsappService.sendCatalogPrompt(from, "Browse our products and add what you'd like to your cart:");
      } else if (replyId === "pay_online" || replyId === "pay_cod") {
        const whatsappOrder = await WhatsappOrder.findOne({
          whatsappPhone: from,
          status: "awaiting_payment_method"
        }).sort({ createdAt: -1 });
        if (whatsappOrder) {
          if (replyId === "pay_online") {
            await createPaymentLinkAndNotify(whatsappOrder);
          } else {
            await confirmCodOrder(whatsappOrder);
          }
        }
      } else if (replyId === "apply_coupon") {
        await promptForCoupon(from);
      } else if (replyId === "restart_convo") {
        await handleRestart(from);
      } else if (replyId === "see_offers") {
        await sendActiveOffers(from);
      }
      return;
    }

    // Quick-reply buttons tapped from a message *template* (as opposed to one
    // of our own interactive messages) arrive as this separate type.
    if (message.type === "button") {
      if (isCatalogButtonText(message.button?.text)) {
        await whatsappService.sendCatalogPrompt(from, "Browse our products and add what you'd like to your cart:");
      } else if (isApplyCouponButtonText(message.button?.text)) {
        await promptForCoupon(from);
      }
      return;
    }

    if (message.type === "text") {
      const text = message.text?.body?.trim() || "";

      // A restart/greeting keyword always wins — it frees a customer stuck in a
      // half-finished order (e.g. an address the parser keeps rejecting).
      if (isRestartCommand(text)) {
        await handleRestart(from);
        return;
      }

      const awaiting = await WhatsappOrder.findOne({
        whatsappPhone: from,
        status: { $in: ["awaiting_pincode", "awaiting_name", "awaiting_address", "awaiting_coupon", "awaiting_location"] }
      }).sort({ createdAt: -1 });

      if (awaiting?.status === "awaiting_pincode") {
        await handlePincodeReply(awaiting, text);
        return;
      }
      if (awaiting?.status === "awaiting_name") {
        await handleNameReply(awaiting, text);
        return;
      }
      if (awaiting?.status === "awaiting_address") {
        await handleAddressReply(awaiting, text);
        return;
      }
      if (awaiting?.status === "awaiting_coupon") {
        await handleCouponReply(awaiting, text);
        return;
      }
      if (awaiting?.status === "awaiting_location") {
        await handleLocationText(awaiting, text);
        return;
      }

      // Free-text question ("250 gm free kaise milega?") — let the AI answer
      // it with live offers/prices, keeping the catalogue and offers one tap away.
      const aiReply = await whatsappAi.generateReply({ conversation, customerName: profileName, phone: from });
      if (aiReply) {
        const quickActions = [
          { id: "browse_catalog", title: "🛒 View Catalogue" },
          { id: "see_offers", title: "🎉 See Offers" }
        ];
        // Interactive message bodies are capped at 1024 characters.
        if (aiReply.length <= 1024) {
          await whatsappService.sendButtons(from, aiReply, quickActions);
        } else {
          await whatsappService.sendText(from, aiReply.slice(0, 4000));
          await whatsappService.sendButtons(from, "Order karne ke liye 👇", quickActions);
        }
        return;
      }

      // AI unavailable — show 3 helpful options.
      await whatsappService.sendButtons(
        from,
        "Sorry, is message ko samajh nahi paaya 🙏\n\nNeeche se choose karein:",
        [
          { id: "restart_convo", title: "🔄 Restart" },
          { id: "browse_catalog", title: "🛒 View Catalogue" },
          { id: "see_offers", title: "🎉 See Offers" }
        ]
      );
    }
  } catch (error) {
    console.error("WhatsApp webhook processing error:", error.stack || error.message);
    // Never leave a customer waiting in silence.
    if (replyTo) {
      await whatsappService
        .sendButtons(
          replyTo,
          "Sorry 🙏 abhi aapka message process karne me dikkat aa gayi. Dobara bhejein, ya *Restart* dabake naya order shuru karein.",
          [
            { id: "restart_convo", title: "🔄 Restart" },
            { id: "browse_catalog", title: "🛒 View Catalogue" }
          ]
        )
        .catch(() => {});
    }
  }
};

// Customer submitted their WhatsApp cart — build it against real DB prices
// (never trust the price WhatsApp echoes back), then ask for their delivery
// pincode first so we can check deliverability before collecting the address.
const handleCartOrder = async (from, order) => {
  const items = order?.product_items || [];
  if (!items.length) {
    await whatsappService.sendText(from, "Your cart looks empty — please add a product and try again.");
    return;
  }

  const productIds = items.map((i) => i.product_retailer_id);
  const products = await Product.find({ _id: { $in: productIds }, isActive: true })
    .populate("seller")
    .populate("shop")
    .populate("category");
  const productMap = new Map(products.map((p) => [p._id.toString(), p]));

  const resolvedItems = [];
  const unavailable = [];
  // Same price the app cart would charge — active admin discount campaigns applied.
  const discounts = await getActiveDiscounts();

  for (const item of items) {
    const product = productMap.get(item.product_retailer_id);
    if (!product || product.stockStatus === "out-of-stock") {
      unavailable.push(item.product_retailer_id);
      continue;
    }
    const quantity = Number(item.quantity) || 1;
    const { effectivePrice } = getEffectivePrice(product, discounts);
    resolvedItems.push({ product: product._id, quantity, price: effectivePrice });
  }

  if (!resolvedItems.length) {
    await whatsappService.sendText(from, "Sorry, none of those items are available right now.");
    return;
  }

  const { text: itemLines, totalMRP } = await buildItemLines(resolvedItems);
  const summary = unavailable.length
    ? `${itemLines}\n\n(${unavailable.length} item(s) removed — out of stock)`
    : itemLines;

  const user = await getOrCreateWhatsappUser(from);
  const subtotal = resolvedItems.reduce((sum, i) => sum + i.price * i.quantity, 0);

  // Ask for pincode first to verify product deliverability, then collect
  // name and address sequentially — final billing (delivery/handling/GST) is
  // calculated in handleAddressReply once the full address is in.
  await WhatsappOrder.create({
    whatsappPhone: from,
    items: resolvedItems,
    subtotal,
    user: user._id,
    status: "awaiting_pincode"
  });

  await whatsappService.sendText(
    from,
    `Your order:\n\n${summary}\n\n` +
      (totalMRP > subtotal ? `MRP Total: ₹${formatMoney(totalMRP)}\nProduct Discount: -₹${formatMoney(totalMRP - subtotal)}\n` : "") +
      `Item Total: ₹${formatMoney(subtotal)}\n(delivery, handling and GST calculated after your pincode)\n\n${PINCODE_PROMPT}`
  );
};

// Asks whether to pay online (Razorpay link) or cash on delivery before
// actually placing/charging the order. Shows the resolved delivery address
// back to the customer so they can catch a mistake before paying.
const promptPaymentMethod = async (whatsappOrder) => {
  const buttons = [
    { id: "pay_online", title: "Pay Online" },
    { id: "pay_cod", title: "Cash on Delivery" }
  ];
  if (!whatsappOrder.couponCode) buttons.push({ id: "apply_coupon", title: "Apply Coupon" });

  await whatsappService.sendButtons(
    whatsappOrder.whatsappPhone,
    `Delivering to:\n${formatAddress(whatsappOrder.shippingAddress)}\n\n` +
      `Your order:\n\n${await buildFullBill(whatsappOrder)}\n\nHow would you like to pay?`,
    buttons
  );
};

// Triggered either from the "Apply Coupon" button at the payment-method stage,
// or from a marketing template's own "Apply Coupon" quick-reply button.
const promptForCoupon = async (from) => {
  const whatsappOrder = await WhatsappOrder.findOne({
    whatsappPhone: from,
    status: "awaiting_payment_method"
  }).sort({ createdAt: -1 });

  if (!whatsappOrder) {
    await whatsappService.sendButtons(
      from,
      "Add some products to your cart first, then I'll help you apply a coupon!",
      [{ id: "browse_catalog", title: "View Catalog" }]
    );
    return;
  }

  whatsappOrder.status = "awaiting_coupon";
  await whatsappOrder.save();
  await whatsappService.sendText(from, "Please reply with your coupon code:");
};

// Customer replied with a coupon code while an order was awaiting one —
// re-runs the same pricing math with the coupon included, same validation
// (expiry, per-user limit, min order amount, product scope) as web/app
// checkout. On any failure, falls back to showing payment options without it
// rather than leaving the customer stuck.
const handleCouponReply = async (whatsappOrder, text) => {
  const products = await Product.find({ _id: { $in: whatsappOrder.items.map((i) => i.product) } })
    .populate("seller")
    .populate("shop")
    .populate("category");

  try {
    const pricing = await calculateOrderPricing({
      items: whatsappOrder.items,
      products,
      coupon: { code: text.trim() },
      paymentMethod: "cod",
      userId: whatsappOrder.user,
      customerLat: whatsappOrder.shippingAddress?.lat,
      customerLng: whatsappOrder.shippingAddress?.lng
    });

    whatsappOrder.subtotal = pricing.subtotal;
    whatsappOrder.deliveryCharges = pricing.deliveryCharges;
    whatsappOrder.handlingCharge = pricing.handlingCharge;
    whatsappOrder.totalGst = pricing.totalGst;
    whatsappOrder.total = pricing.total;
    whatsappOrder.finalAmount = pricing.finalAmount;
    whatsappOrder.couponCode = pricing.appliedCoupon?.code || null;
    whatsappOrder.couponDiscount = pricing.discount || 0;
    whatsappOrder.couponBenefitType = pricing.appliedCoupon?.benefitType || null;
    whatsappOrder.couponAppliedItems = pricing.appliedCoupon?.appliedItems || [];
    whatsappOrder.couponFreebieRule = pricing.appliedCoupon?.freebieRule || null;
    whatsappOrder.status = "awaiting_payment_method";
    await whatsappOrder.save();

    await whatsappService.sendText(whatsappOrder.whatsappPhone, `Coupon ${whatsappOrder.couponCode} applied! 🎉`);
  } catch (error) {
    whatsappOrder.status = "awaiting_payment_method";
    await whatsappOrder.save();
    await whatsappService.sendText(whatsappOrder.whatsappPhone, error.message || "That coupon couldn't be applied.");
  }

  await promptPaymentMethod(whatsappOrder);
};

const loadPricingProducts = (items) =>
  Product.find({ _id: { $in: items.map((i) => i.product) } })
    .populate("seller")
    .populate("shop")
    .populate("category");

// Delivery depends only on how far each product's shop is from the customer
// (same rule as web/app checkout). Returns the cart items that can't reach them.
const findOutOfRangeItems = async (items, lat, lng, pinCode) => {
  const location = await resolveCustomerLocation({ lat, lng, pincode: pinCode });
  if (!location) return [];
  const products = await Product.find({ _id: { $in: items.map((i) => i.product) } })
    .select("name shop seller")
    .lean();
  const blocked = new Set(
    (await findUndeliverableProducts(products, location)).map(({ product }) => product._id.toString())
  );
  return items.filter((i) => blocked.has(i.product.toString()));
};

// Drops items that can't reach this customer: products deleted / switched off /
// out of stock since they were added, and products whose shop is too far away.
// Tells the customer plainly what was removed and why. Returns false (and
// closes the order) when nothing deliverable is left.
const dropOutOfRangeItems = async (whatsappOrder, lat, lng, pinCode) => {
  const ids = whatsappOrder.items.map((i) => i.product);
  const live = await Product.find({ _id: { $in: ids }, isActive: { $ne: false } }).select("name stockStatus").lean();
  const liveMap = new Map(live.map((p) => [p._id.toString(), p]));
  const unavailable = whatsappOrder.items.filter((i) => {
    const product = liveMap.get(i.product.toString());
    return !product || product.stockStatus === "out-of-stock";
  });
  const stillListed = whatsappOrder.items.filter((i) => !unavailable.includes(i));
  const tooFar = stillListed.length ? await findOutOfRangeItems(stillListed, lat, lng, pinCode) : [];
  if (!unavailable.length && !tooFar.length) return true;

  const nameOf = (i) => liveMap.get(i.product.toString())?.name || "ek item jo ab available nahi hai";
  const removed = new Set([...unavailable, ...tooFar]);
  const remaining = whatsappOrder.items.filter((i) => !removed.has(i));

  const reasons = [];
  if (tooFar.length) {
    reasons.push(`🚫 *Aapke area (pincode ${pinCode}) me inki delivery possible nahi hai* — ye jis shop se aate hain wo aapse bahut door hai:\n${tooFar.map((i) => `• ${nameOf(i)}`).join("\n")}`);
  }
  if (unavailable.length) {
    reasons.push(`❌ Ye ab available nahi hain:\n${unavailable.map((i) => `• ${nameOf(i)}`).join("\n")}`);
  }

  if (!remaining.length) {
    whatsappOrder.status = "undeliverable";
    await whatsappOrder.save();
    await whatsappService.sendButtons(
      whatsappOrder.whatsappPhone,
      `Sorry 🙏 ye order place nahi ho sakta.\n\n${reasons.join("\n\n")}\n\nYe order cancel kar diya hai. Aapke area me jo products deliver hote hain, wo catalogue me dekhein 👇`,
      [{ id: "browse_catalog", title: "🛒 View Catalogue" }]
    );
    return false;
  }

  whatsappOrder.items = remaining;
  whatsappOrder.subtotal = remaining.reduce((sum, i) => sum + i.price * i.quantity, 0);
  await whatsappOrder.save();
  await whatsappService.sendText(
    whatsappOrder.whatsappPhone,
    `Note 🙏 kuch items cart se hata diye:\n\n${reasons.join("\n\n")}\n\n✅ Baaki order jo deliver hoga:\n${(await buildItemLines(remaining)).text}`
  );
  return true;
};

// Customer replied with their 6-digit pincode — check if every product in the
// cart can be delivered there. If yes, resolve coordinates (and city/state)
// and ask for their name; otherwise tell them it's not deliverable.
const handlePincodeReply = async (whatsappOrder, text) => {
  const pinCode = parsePincode(text);
  if (!pinCode) {
    await whatsappService.sendText(
      whatsappOrder.whatsappPhone,
      `I couldn't find a valid 6-digit pincode.\n\n${PINCODE_PROMPT}\n\n_(Or reply *restart* to start over.)_`
    );
    return;
  }

  const coords = await resolvePincode(pinCode);
  if (!(await dropOutOfRangeItems(whatsappOrder, coords?.lat, coords?.lng, pinCode))) {
    return;
  }

  whatsappOrder.shippingAddress = {
    pinCode,
    ...(coords?.city && { city: coords.city }),
    ...(coords?.state && { state: coords.state }),
    ...(coords && { lat: coords.lat, lng: coords.lng })
  };
  whatsappOrder.status = "awaiting_name";
  await whatsappOrder.save();

  await whatsappService.sendText(
    whatsappOrder.whatsappPhone,
    `Great! Delivery is available at pincode ${pinCode} ✅\n\n${NAME_PROMPT}`
  );
};

// Customer replied with their name after pincode verification — save it and
// ask for their delivery address next.
const handleNameReply = async (whatsappOrder, text) => {
  const name = parseName(text);
  if (!name) {
    await whatsappService.sendText(
      whatsappOrder.whatsappPhone,
      `Please enter a valid name.\n\n${NAME_PROMPT}`
    );
    return;
  }

  whatsappOrder.shippingAddress.name = name;
  whatsappOrder.status = "awaiting_address";
  await whatsappOrder.save();

  const { city, state, pinCode } = whatsappOrder.shippingAddress;
  const prompt =
    city && state
      ? `Thanks, ${name}! Please share your delivery address (house/flat no., street, locality) for ${city}, ${state} - ${pinCode}:`
      : `Thanks, ${name}!\n\n${ADDRESS_PROMPT}`;

  await whatsappService.sendText(whatsappOrder.whatsappPhone, prompt);
};

// Customer replied with their delivery address after pincode and name —
// parses it, calculates pricing, and moves on to the payment-method prompt.
const handleAddressReply = async (whatsappOrder, text) => {
  const parsed = parseAddressDetails(text, whatsappOrder.shippingAddress);
  if (!parsed) {
    await whatsappService.sendText(
      whatsappOrder.whatsappPhone,
      `I couldn't read that address — please resend it in this format:\n\n${ADDRESS_PROMPT}\n\n_(Or reply *restart* to start over.)_`
    );
    return;
  }

  const savedPin = whatsappOrder.shippingAddress?.pinCode;
  const pinChanged = parsed.pinCode !== savedPin;

  // Reuse coordinates already resolved at the pincode step unless the customer
  // sent a different pincode or the earlier lookup missed.
  let coords =
    !pinChanged &&
    whatsappOrder.shippingAddress?.lat != null &&
    whatsappOrder.shippingAddress?.lng != null
      ? { lat: whatsappOrder.shippingAddress.lat, lng: whatsappOrder.shippingAddress.lng }
      : null;
  if (!coords) {
    coords = await resolvePincode(parsed.pinCode);
  }

  // Try to place the typed address itself (street / colony / landmark) — far
  // more exact than the pincode centre. Only trusted matches come back.
  let addressFound = false;
  if (coords) {
    const hit = await geocodeAddress({
      addressLine: parsed.addressLine,
      city: parsed.city,
      pincode: parsed.pinCode,
      near: coords
    });
    if (hit) {
      coords = { lat: hit.lat, lng: hit.lng };
      addressFound = true;
      console.log(`[WA] Address located for ${whatsappOrder._id}: ${hit.matched}`);
    }
  }

  const shippingAddress = {
    ...parsed,
    phone: normalizeWaPhone(whatsappOrder.whatsappPhone),
    ...(coords && { lat: coords.lat, lng: coords.lng })
  };

  whatsappOrder.shippingAddress = shippingAddress;

  // The pincode step already checks this, but the pincode may have changed
  // here or its coordinates may not have resolved back then.
  if (!(await dropOutOfRangeItems(whatsappOrder, coords?.lat, coords?.lng, parsed.pinCode))) {
    return;
  }

  const pricing = await priceWhatsappOrder(whatsappOrder, coords);
  if (!pricing) return;

  // Delivery charge depends on the exact distance, which a pincode can't give
  // (every customer in a pincode gets its centre). If the address itself
  // couldn't be located, ask for their 📍 location.
  // Not needed when the typed address was located.
  if (pricing.deliveryCharges > 0 && !addressFound) {
    whatsappOrder.status = "awaiting_location";
    await whatsappOrder.save();
    await askForLocation(whatsappOrder);
    return;
  }

  await applyPricingAndAskPayment(whatsappOrder, pricing);
};

// Prices the cart for these coordinates. Sends the customer an error and
// returns null if pricing fails, so the flow never goes silent.
const priceWhatsappOrder = async (whatsappOrder, coords) => {
  try {
    return await calculateOrderPricing({
      items: whatsappOrder.items,
      products: await loadPricingProducts(whatsappOrder.items),
      paymentMethod: "cod",
      userId: whatsappOrder.user,
      customerLat: coords?.lat,
      customerLng: coords?.lng
    });
  } catch (error) {
    console.error(`WhatsApp order ${whatsappOrder._id} pricing failed:`, error.message);
    await whatsappService.sendButtons(
      whatsappOrder.whatsappPhone,
      "Sorry 🙏 aapka bill banane me dikkat aa gayi. Thodi der baad dobara try karein, ya *restart* likh kar naya order shuru karein.",
      [{ id: "restart_convo", title: "🔄 Restart" }]
    );
    return null;
  }
};

const applyPricingAndAskPayment = async (whatsappOrder, pricing) => {
  whatsappOrder.subtotal = pricing.subtotal;
  whatsappOrder.deliveryCharges = pricing.deliveryCharges;
  whatsappOrder.handlingCharge = pricing.handlingCharge;
  whatsappOrder.totalGst = pricing.totalGst;
  whatsappOrder.total = pricing.total;
  whatsappOrder.finalAmount = pricing.finalAmount;
  whatsappOrder.status = "awaiting_payment_method";
  await whatsappOrder.save();

  await promptPaymentMethod(whatsappOrder);
};

// A shared location this far from the pincode they gave is probably not the
// delivery address (e.g. sent from the office), so we ask again.
const LOCATION_MAX_OFFSET_KM = Number(process.env.WHATSAPP_LOCATION_MAX_OFFSET_KM) || 5;

const askForLocation = async (whatsappOrder, prefix = "") => {
  const body =
    `${prefix}📍 Delivery charge doori ke hisaab se lagta hai. Neeche button dabakar *delivery wali jagah ki location* bhejein (map par pin sahi jagah rakh sakte hain).\n\n` +
    `Location nahi bhejni? *skip* likhein — tab pincode ke hisaab se charge lagega.`;
  const fallback =
    `${prefix}📍 Delivery charge doori ke hisaab se lagta hai. 📎 (attach) → *Location* se delivery wali jagah ki location bhejein.\n\n` +
    `Location nahi bhejni? *skip* likhein — tab pincode ke hisaab se charge lagega.`;
  await whatsappService.sendLocationRequest(whatsappOrder.whatsappPhone, body, fallback);
};

// Customer typed instead of sharing a location.
const handleLocationText = async (whatsappOrder, text) => {
  if (/^\s*(skip|no|nahi|nhi|na|later|baad me)\b/i.test(text)) {
    const { lat, lng } = whatsappOrder.shippingAddress || {};
    const pricing = await priceWhatsappOrder(whatsappOrder, lat != null && lng != null ? { lat, lng } : null);
    if (pricing) await applyPricingAndAskPayment(whatsappOrder, pricing);
    return;
  }
  await askForLocation(whatsappOrder, "Location ka intezaar hai 🙂\n\n");
};

// Customer shared a 📍 location: price on the exact distance.
const handleLocationReply = async (whatsappOrder, location) => {
  const lat = Number(location?.latitude);
  const lng = Number(location?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    await askForLocation(whatsappOrder, "Location sahi se nahi mili 🙏\n\n");
    return;
  }

  const pinCode = whatsappOrder.shippingAddress?.pinCode;
  const pinCentre = await getPincodeLocation(pinCode);
  if (pinCentre && distanceKm(pinCentre, { lat, lng }) > LOCATION_MAX_OFFSET_KM) {
    await askForLocation(
      whatsappOrder,
      `Ye location pincode ${pinCode} se kaafi door lag rahi hai 🤔 Kya ye delivery wali jagah hai?\n\n`
    );
    return;
  }

  whatsappOrder.shippingAddress = { ...(whatsappOrder.shippingAddress?.toObject?.() || whatsappOrder.shippingAddress), lat, lng };
  if (!(await dropOutOfRangeItems(whatsappOrder, lat, lng, pinCode))) return;

  const pricing = await priceWhatsappOrder(whatsappOrder, { lat, lng });
  if (pricing) await applyPricingAndAskPayment(whatsappOrder, pricing);
};


const createPaymentLinkAndNotify = async (whatsappOrder) => {
  const phone = normalizeWaPhone(whatsappOrder.whatsappPhone);

  const paymentLink = await razorpay.paymentLink.create({
    amount: Math.round(whatsappOrder.finalAmount * 100), // paise
    currency: "INR",
    description: `GMKart order via WhatsApp (${whatsappOrder.items.length} item(s))`,
    customer: { contact: `+91${phone}` },
    notify: { sms: false, email: false },
    notes: { source: "whatsapp", whatsappOrderId: whatsappOrder._id.toString() }
  });

  whatsappOrder.razorpayPaymentLinkId = paymentLink.id;
  whatsappOrder.paymentLinkUrl = paymentLink.short_url;
  whatsappOrder.status = "pending";
  await whatsappOrder.save();

  await whatsappService.sendPaymentLink(
    whatsappOrder.whatsappPhone,
    await buildFullBill(whatsappOrder),
    paymentLink.short_url
  );

  await sendPaymentQr(whatsappOrder);
};

const QR_EXPIRY_MINUTES = Number(process.env.WHATSAPP_QR_EXPIRY_MINUTES) || 30;

// A single-use UPI QR for the same amount, sent as an image right after the
// link — for customers paying from another phone. Optional: if Razorpay QR
// Codes isn't enabled on the account (or anything else fails), the link alone
// still works, so this only logs.
const sendPaymentQr = async (whatsappOrder) => {
  try {
    const qr = await razorpay.qrCode.create({
      type: "upi_qr",
      name: "GMKart",
      usage: "single_use",
      fixed_amount: true,
      payment_amount: Math.round(whatsappOrder.finalAmount * 100), // paise
      description: `GMKart WhatsApp order ${whatsappOrder._id}`,
      close_by: Math.floor(Date.now() / 1000) + QR_EXPIRY_MINUTES * 60,
      notes: { source: "whatsapp", whatsappOrderId: whatsappOrder._id.toString() }
    });
    whatsappOrder.razorpayQrCodeId = qr.id;
    whatsappOrder.qrCodeImageUrl = qr.image_url;
    await whatsappOrder.save();
    await whatsappService.sendImage(whatsappOrder.whatsappPhone, qr.image_url, "[UPI QR code]");
  } catch (error) {
    const reason = error?.error?.description || error.message;
    console.warn(`[WA QR] Skipped QR for WhatsappOrder ${whatsappOrder._id}: ${reason}`);
  }
};

// Once one way of paying has gone through, switch the other off so the
// customer can't pay twice.
const closeOtherPaymentMethod = async (whatsappOrder, paidVia) => {
  try {
    if (paidVia === "link" && whatsappOrder.razorpayQrCodeId) {
      await razorpay.qrCode.close(whatsappOrder.razorpayQrCodeId);
    }
    if (paidVia === "qr" && whatsappOrder.razorpayPaymentLinkId) {
      await razorpay.paymentLink.cancel(whatsappOrder.razorpayPaymentLinkId);
    }
  } catch (error) {
    // Already closed / expired / cancelled — nothing to do.
    console.log(`[WA payment] Could not close the ${paidVia === "link" ? "QR" : "link"} for ${whatsappOrder._id}: ${error?.error?.description || error.message}`);
  }
};

// Places the order immediately against the real Order collection, same as
// the paid-webhook path below, but with no payment taken yet.
const confirmCodOrder = async (whatsappOrder) => {
  try {
    const order = await createOrderForWhatsapp(whatsappOrder, {
      paymentMethod: "cod",
      paymentStatus: "pending"
    });

    whatsappOrder.status = "cod_confirmed";
    whatsappOrder.order = order._id;
    await whatsappOrder.save();

    await whatsappService.sendText(whatsappOrder.whatsappPhone, buildOrderConfirmedMessage(order, "COD"));
    await whatsappService.sendText(whatsappOrder.whatsappPhone, await buildFullBill(whatsappOrder));
  } catch (error) {
    console.error("confirmCodOrder error:", error.message);
  }
};

// Shared by the COD and paid-online paths below — builds and saves the real
// Order from a WhatsappOrder, and fires the usual driver/seller notifications.
const createOrderForWhatsapp = async (whatsappOrder, { paymentMethod, paymentStatus, razorpayPaymentId }) => {
  let userId = whatsappOrder.user;
  if (!userId) {
    const user = await getOrCreateWhatsappUser(whatsappOrder.whatsappPhone);
    userId = user?._id;
    whatsappOrder.user = userId;
  }
  if (!userId) throw new Error(`No user available for WhatsApp order ${whatsappOrder._id}`);

  const primarySellerProduct = await Product.findById(whatsappOrder.items[0].product).select("seller");

  const order = new Order({
    user: userId,
    seller: primarySellerProduct?.seller,
    items: whatsappOrder.items,
    subtotal: whatsappOrder.subtotal,
    total: whatsappOrder.total,
    finalAmount: whatsappOrder.finalAmount,
    deliveryCharges: whatsappOrder.deliveryCharges,
    handlingCharge: whatsappOrder.handlingCharge,
    totalGst: whatsappOrder.totalGst,
    shippingAddress: whatsappOrder.shippingAddress,
    paymentMethod,
    paymentStatus,
    ...(razorpayPaymentId && { razorpayPaymentId }),
    ...(whatsappOrder.couponCode && {
      coupon: {
        code: whatsappOrder.couponCode,
        discount: whatsappOrder.couponDiscount,
        benefitType: whatsappOrder.couponBenefitType,
        ...(whatsappOrder.couponFreebieRule && { freebieRule: whatsappOrder.couponFreebieRule }),
        ...(whatsappOrder.couponAppliedItems?.length && { appliedItems: whatsappOrder.couponAppliedItems })
      }
    }),
    status: paymentStatus === "paid" ? "confirmed" : "pending"
  });
  await order.save();

  if (whatsappOrder.couponCode) {
    const Coupon = require("../../models/coupon");
    await Coupon.findOneAndUpdate({ code: whatsappOrder.couponCode }, { $inc: { usedCount: 1 } });
  }

  try {
    const { notifyDriversForOrder, notifySellersForOrder } = require("../order/order");
    if (typeof notifyDriversForOrder === "function") {
      await notifyDriversForOrder(order, userId);
    }
    if (typeof notifySellersForOrder === "function") {
      await notifySellersForOrder(order);
    }
  } catch (_) {}

  return order;
};

// ─── Online payment received (payment link or UPI QR) ──────────────────────
// Turns a paid WhatsApp cart into a real Order, same as any other checkout.
// Safe to call repeatedly: Razorpay retries webhooks and the reconcile sweep
// may also find the same payment.
const completeWhatsappOnlinePayment = async (whatsappOrder, paymentEntity, paidVia) => {
  const tag = `[WA ${paidVia} paid]`;
  if (whatsappOrder.status === "paid" && whatsappOrder.order) {
    const existing = await Order.findById(whatsappOrder.order).select("orderId razorpayPaymentId").lean();
    if (paymentEntity?.id && existing?.razorpayPaymentId && existing.razorpayPaymentId !== paymentEntity.id) {
      // Paid through both the link and the QR before either was closed.
      console.error(
        `${tag} DOUBLE PAYMENT for WhatsappOrder ${whatsappOrder._id} (order ${existing.orderId}): ` +
        `kept ${existing.razorpayPaymentId}, refund ${paymentEntity.id} from the Razorpay dashboard`
      );
    } else {
      console.log(`${tag} Order already created for WhatsappOrder ${whatsappOrder._id}`);
    }
    return;
  }

  const order = await createOrderForWhatsapp(whatsappOrder, {
    paymentMethod: "online",
    paymentStatus: "paid",
    razorpayPaymentId: paymentEntity?.id
  });

  whatsappOrder.status = "paid";
  whatsappOrder.order = order._id;
  await whatsappOrder.save();

  console.log(`${tag} Created Order ${order.orderId} from WhatsappOrder ${whatsappOrder._id}`);

  await closeOtherPaymentMethod(whatsappOrder, paidVia);
  await whatsappService.sendText(whatsappOrder.whatsappPhone, buildOrderConfirmedMessage(order, "Paid"));
  await whatsappService.sendText(whatsappOrder.whatsappPhone, await buildFullBill(whatsappOrder));
};

// Finds the WhatsappOrder by the stored Razorpay id, falling back to the
// whatsappOrderId we put in the entity's notes at creation.
const findWhatsappOrderFor = async (idField, entity) => {
  const byId = entity?.id ? await WhatsappOrder.findOne({ [idField]: entity.id }) : null;
  if (byId) return byId;
  const noteId = entity?.notes?.whatsappOrderId;
  return noteId && mongoose.Types.ObjectId.isValid(noteId) ? WhatsappOrder.findById(noteId) : null;
};

// Razorpay payment_link.paid webhook (and the reconcile sweep).
exports.handleWhatsappPaymentLinkPaid = async (paymentLinkEntity, paymentEntity) => {
  try {
    const whatsappOrder = await findWhatsappOrderFor("razorpayPaymentLinkId", paymentLinkEntity);
    if (!whatsappOrder) {
      console.warn(`[WA link paid] No WhatsappOrder matched (linkId=${paymentLinkEntity?.id})`);
      return;
    }
    await completeWhatsappOnlinePayment(whatsappOrder, paymentEntity, "link");
  } catch (error) {
    console.error("handleWhatsappPaymentLinkPaid error:", error.stack || error.message);
  }
};

// Razorpay qr_code.credited webhook (and the reconcile sweep).
exports.handleWhatsappQrPaid = async (qrEntity, paymentEntity) => {
  try {
    const whatsappOrder = await findWhatsappOrderFor("razorpayQrCodeId", qrEntity);
    if (!whatsappOrder) {
      console.warn(`[WA qr paid] No WhatsappOrder matched (qrId=${qrEntity?.id})`);
      return;
    }
    if (paymentEntity?.status && paymentEntity.status !== "captured") {
      console.warn(`[WA qr paid] Payment ${paymentEntity.id} is ${paymentEntity.status}, not captured — skipping`);
      return;
    }
    await completeWhatsappOnlinePayment(whatsappOrder, paymentEntity, "qr");
  } catch (error) {
    console.error("handleWhatsappQrPaid error:", error.stack || error.message);
  }
};

// ─── GET: Product feed Meta polls to keep the Commerce Catalog in sync ─────
// No manual re-upload needed — this mirrors the live Product collection.
exports.catalogFeed = async (req, res) => {
  try {
    const products = await Product.find({ isActive: true })
      .select("name slug description price images stockStatus category")
      .lean();

    const header = ["id", "title", "description", "availability", "condition", "price", "link", "image_link"];
    const rows = products.map((p) => {
      const image = p.images?.[0]?.url || "";
      const link = `https://www.gmkart.com/product/${Product.slugifyProductName(p.name) || p.slug || p._id}`;
      const availability = p.stockStatus === "in-stock" ? "in stock" : "out of stock";
      const description = (p.description || p.name || "")
        .replace(/<[^>]*>/g, " ") // strip HTML tags — Meta's catalog shows raw text, not markup
        .replace(/&nbsp;/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500);
      return [
        p._id.toString(),
        (p.name || "").replace(/\t/g, " "),
        description,
        availability,
        "new",
        `${p.price} INR`,
        link,
        image
      ].join("\t");
    });

    res.setHeader("Content-Type", "text/tab-separated-values");
    res.send([header.join("\t"), ...rows].join("\n"));
  } catch (error) {
    console.error("Catalog feed error:", error.message);
    res.status(500).send("");
  }
};

exports.normalizeWaPhone = normalizeWaPhone;
