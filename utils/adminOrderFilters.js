const mongoose = require("mongoose");

// Builds the Mongo filter for the admin Orders list and its CSV export from
// query params, so both always show exactly the same orders.

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isId = (v) => mongoose.Types.ObjectId.isValid(v) && String(v).length === 24;
const toNum = (v) => (v === undefined || v === null || v === "" || isNaN(Number(v)) ? null : Number(v));

// "2026-12-13" as an end date should include that whole day (IST).
const parseDate = (value, endOfDay) => {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}+05:30`);
  }
  const d = new Date(value);
  return isNaN(d) ? null : d;
};

const list = (v) => String(v).split(",").map((s) => s.trim()).filter(Boolean);

const SORT_FIELDS = {
  createdAt: "createdAt",
  finalAmount: "finalAmount",
  deliveredAt: "deliveredAt",
  orderId: "orderId",
  status: "status"
};

async function buildAdminOrderFilter(query = {}) {
  const User = mongoose.models.User || require("../models/user");
  const WhatsappOrder = require("../models/whatsappOrder");
  const and = [];

  if (query.status && query.status !== "all") {
    const statuses = list(query.status);
    and.push({ status: statuses.length > 1 ? { $in: statuses } : statuses[0] });
  }
  if (query.paymentStatus && query.paymentStatus !== "all") and.push({ paymentStatus: query.paymentStatus });
  if (query.paymentMethod && query.paymentMethod !== "all") and.push({ paymentMethod: query.paymentMethod });
  if (query.refundStatus && query.refundStatus !== "all") and.push({ refundStatus: query.refundStatus });

  // Date range on the chosen field (order placed by default, or delivered)
  const dateField = query.dateField === "deliveredAt" ? "deliveredAt" : "createdAt";
  const from = parseDate(query.startDate, false);
  const to = parseDate(query.endDate, true);
  if (from || to) {
    const range = {};
    if (from) range.$gte = from;
    if (to) range.$lte = to;
    and.push({ [dateField]: range });
  }

  // Amount range
  const minAmount = toNum(query.minAmount);
  const maxAmount = toNum(query.maxAmount);
  if (minAmount !== null || maxAmount !== null) {
    const range = {};
    if (minAmount !== null) range.$gte = minAmount;
    if (maxAmount !== null) range.$lte = maxAmount;
    and.push({ finalAmount: range });
  }

  if (query.seller && query.seller !== "all" && isId(query.seller)) {
    and.push({ seller: new mongoose.Types.ObjectId(query.seller) });
  }

  if (query.driver && query.driver !== "all") {
    if (query.driver === "unassigned") and.push({ driver: null });
    else if (query.driver === "assigned") and.push({ driver: { $ne: null } });
    else if (isId(query.driver)) and.push({ driver: new mongoose.Types.ObjectId(query.driver) });
  }

  if (query.pincode) {
    and.push({ "shippingAddress.pinCode": { $regex: `^${escapeRegex(query.pincode.trim())}` } });
  }
  if (query.city) {
    and.push({ "shippingAddress.city": { $regex: escapeRegex(query.city.trim()), $options: "i" } });
  }

  if (query.coupon === "yes") and.push({ "coupon.code": { $nin: [null, ""] } });
  else if (query.coupon === "no") and.push({ $or: [{ "coupon.code": null }, { "coupon.code": "" }] });
  else if (query.couponCode) {
    and.push({ "coupon.code": { $regex: `^${escapeRegex(query.couponCode.trim())}$`, $options: "i" } });
  }

  if (query.wallet === "yes") and.push({ walletDeduction: { $gt: 0 } });
  else if (query.wallet === "no") and.push({ $or: [{ walletDeduction: { $lte: 0 } }, { walletDeduction: null }] });

  if (query.freeDelivery === "yes") and.push({ $or: [{ deliveryCharges: 0 }, { deliveryCharges: null }] });
  else if (query.freeDelivery === "no") and.push({ deliveryCharges: { $gt: 0 } });

  // Where the order came from: WhatsApp bot vs app/website
  if (query.source === "whatsapp" || query.source === "app") {
    const waOrderIds = await WhatsappOrder.distinct("order", { order: { $ne: null } });
    and.push({ _id: query.source === "whatsapp" ? { $in: waOrderIds } : { $nin: waOrderIds } });
  }

  // Free-text search: order id, customer name/phone/email, shipping name/phone, address
  const search = (query.search || "").trim();
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: "i" };
    const digits = search.replace(/\D/g, "");
    const userOr = [{ name: rx }, { email: rx }, { phone: rx }];
    if (digits.length >= 4) userOr.push({ phone: { $regex: escapeRegex(digits.slice(-10)) } });
    const users = await User.find({ $or: userOr }).select("_id").limit(500).lean();

    const or = [
      { orderId: rx },
      { "shippingAddress.name": rx },
      { "shippingAddress.phone": rx },
      { "shippingAddress.addressLine": rx }
    ];
    if (digits.length >= 4) or.push({ "shippingAddress.phone": { $regex: escapeRegex(digits.slice(-10)) } });
    if (users.length) or.push({ user: { $in: users.map((u) => u._id) } });
    if (isId(search)) or.push({ _id: new mongoose.Types.ObjectId(search) });
    and.push({ $or: or });
  }

  const filter = and.length ? { $and: and } : {};

  const sortField = SORT_FIELDS[query.sortBy] || "createdAt";
  const sort = { [sortField]: query.sortOrder === "asc" ? 1 : -1 };
  if (sortField !== "createdAt") sort.createdAt = -1;

  return { filter, sort };
}

module.exports = { buildAdminOrderFilter };
