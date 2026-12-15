const mongoose = require('mongoose');

// Procurement data belongs either to GMKart central (admin login) or to one
// seller (seller login). Every query is scoped with ownerScope(ctx).

const IST_OFFSET = '+05:30';

function ownerCtx(req) {
  const u = req.erpUser || {};
  if (u.role === 'seller') {
    const seller = new mongoose.Types.ObjectId(String(u.sellerId));
    const shopId = u.shopId ? new mongoose.Types.ObjectId(String(u.shopId)) : null;
    const productScope = shopId ? { $or: [{ seller }, { shop: shopId }] } : { seller };
    return { ownerType: 'seller', seller, shopId, ownerKey: String(seller), productScope };
  }
  return { ownerType: 'admin', seller: null, shopId: null, ownerKey: 'admin', productScope: {} };
}

const ownerScope = (ctx) => ({ ownerType: ctx.ownerType, seller: ctx.seller });

function actor(req) {
  const u = req.erpUser || {};
  return { role: u.role || '', id: u.id || null, name: u.name || '' };
}

const isId = (v) => mongoose.Types.ObjectId.isValid(v) && String(v).length === 24;
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parsePaging(query, def = 20) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(query.limit, 10) || def));
  return { page, limit, skip: (page - 1) * limit };
}

const paging = (page, limit, total) => ({ page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) });

// 'YYYY-MM-DD' → IST start/end of day
function parseDay(value, endOfDay = false) {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}${IST_OFFSET}`);
  }
  const d = new Date(value);
  return isNaN(d) ? null : d;
}

function dateRange(query, field) {
  const from = parseDay(query.from);
  const to = parseDay(query.to, true);
  if (!from && !to) return {};
  const range = {};
  if (from) range.$gte = from;
  if (to) range.$lte = to;
  return { [field]: range };
}

// YYMM prefix in IST, e.g. 2612 for Dec 2026
function yymm(date = new Date()) {
  const ist = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
  return `${String(ist.getUTCFullYear()).slice(2)}${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function nextCode(ctx, key, prefix) {
  const { ProcurementCounter } = require('../../../models/procurement/common');
  const seq = await ProcurementCounter.next(ctx.ownerKey, key);
  return `${prefix}-${yymm()}${String(seq).padStart(4, '0')}`;
}

function sendError(res, err, label) {
  console.error(`ERP procurement ${label} error:`, err);
  if (err?.status) return res.status(err.status).json({ success: false, message: err.message });
  if (err?.name === 'ValidationError') {
    const first = Object.values(err.errors || {})[0];
    return res.status(400).json({ success: false, message: first?.message || err.message });
  }
  return res.status(500).json({ success: false, message: `Failed to ${label}`, error: err.message });
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

module.exports = {
  ownerCtx,
  ownerScope,
  actor,
  isId,
  escapeRegex,
  parsePaging,
  paging,
  parseDay,
  dateRange,
  nextCode,
  sendError,
  httpError,
  IST_OFFSET,
};
