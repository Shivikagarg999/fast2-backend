const mongoose = require('mongoose');
const Settlement = require('../models/settlement');
const SellerPayout = require('../models/sellerPayout');
const DriverEarning = require('../models/driverEarnings');
const Seller = require('../models/seller');
const Driver = require('../models/driver');
const Order = require('../models/order');

// Weekly settlement: every Monday the previous week (Mon 00:00 – Sun 23:59
// IST) is closed. Each seller and driver who earned on orders delivered in
// that week gets one Settlement; the admin is emailed, pays it (bank / UPI)
// and marks it paid.
//
// Only orders delivered on/after SETTLEMENT_START_DATE count. Older unpaid
// payouts are left as they were, to be handled the old way.

const IST_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const START_DATE = new Date(`${process.env.SETTLEMENT_START_DATE || '2026-12-14'}T00:00:00+05:30`);

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Monday 00:00 IST of the week containing `date`, as a UTC instant.
const weekStartOf = (date) => {
  const ist = new Date(date.getTime() + IST_MS);
  const daysSinceMonday = (ist.getUTCDay() + 6) % 7;
  const mondayIst = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - daysSinceMonday);
  return new Date(mondayIst - IST_MS);
};

// The last fully finished week before `now`.
const lastCompletedWeek = (now = new Date()) => {
  const periodEnd = weekStartOf(now);
  return { periodStart: new Date(periodEnd.getTime() - 7 * DAY_MS), periodEnd };
};

const fmt = (d) => new Date(d.getTime() + IST_MS).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' });
const weekLabelOf = (periodStart, periodEnd) =>
  `${fmt(periodStart)} – ${fmt(new Date(periodEnd.getTime() - 1))} ${new Date(periodEnd.getTime() - 1 + IST_MS).getUTCFullYear()}`;

const createSettlement = async (data, itemIds, ItemModel, claimedStatus) => {
  let settlement;
  try {
    settlement = await Settlement.create(data);
  } catch (error) {
    if (error.code === 11000) return null; // already made for this person + week
    throw error;
  }
  // Mark the items as taken so they can't be paid twice (old payout pages
  // only touch unclaimed items).
  await ItemModel.updateMany(
    { _id: { $in: itemIds }, settlement: null },
    { $set: { settlement: settlement._id, status: claimedStatus } }
  );
  return settlement;
};

const settleSellers = async (periodStart, periodEnd) => {
  const deliveredOrders = await Order.find({
    status: 'delivered',
    $or: [
      { deliveredAt: { $gte: START_DATE, $lt: periodEnd } },
      { deliveredAt: null, updatedAt: { $gte: START_DATE, $lt: periodEnd } }
    ]
  }).select('_id orderId deliveredAt updatedAt').lean();
  if (!deliveredOrders.length) return [];
  const orderMap = new Map(deliveredOrders.map((o) => [String(o._id), o]));

  const payouts = await SellerPayout.find({
    order: { $in: deliveredOrders.map((o) => o._id) },
    status: 'pending',
    settlement: null
  }).lean();

  const bySeller = new Map();
  for (const p of payouts) {
    const key = String(p.seller);
    if (!bySeller.has(key)) bySeller.set(key, []);
    bySeller.get(key).push(p);
  }

  const created = [];
  for (const [sellerId, list] of bySeller) {
    const seller = await Seller.findById(sellerId).select('name businessName phone bankDetails upiId').lean();
    const items = list.map((p) => {
      const o = orderMap.get(String(p.order));
      return { ref: p._id, order: p.order, orderId: o?.orderId, deliveredAt: o?.deliveredAt || o?.updatedAt, orderAmount: round2(p.orderAmount), amount: round2(p.netAmount) };
    });
    const sum = (k) => round2(list.reduce((s, p) => s + (Number(p[k]) || 0), 0));
    const settlement = await createSettlement({
      partyType: 'seller', partyId: sellerId, partyModel: 'Seller',
      partyName: seller?.businessName || seller?.name || 'Seller',
      periodStart, periodEnd, weekLabel: weekLabelOf(periodStart, periodEnd),
      items, itemCount: items.length,
      grossAmount: sum('orderAmount'), platformFee: sum('platformFee'),
      gstOnPlatformFee: sum('gstOnPlatformFee'), tdsDeduction: sum('tdsDeduction'),
      amount: sum('netAmount'),
      payTo: {
        accountHolder: seller?.bankDetails?.accountHolder, accountNumber: seller?.bankDetails?.accountNumber,
        ifscCode: seller?.bankDetails?.ifscCode, bankName: seller?.bankDetails?.bankName,
        upiId: seller?.upiId || seller?.bankDetails?.upiId, phone: seller?.phone
      }
    }, list.map((p) => p._id), SellerPayout, 'processing');
    if (settlement) created.push(settlement);
  }
  return created;
};

const settleDrivers = async (periodStart, periodEnd) => {
  const earnings = await DriverEarning.find({
    status: 'earned',
    settlement: null,
    transactionDate: { $gte: START_DATE, $lt: periodEnd }
  }).lean();
  if (!earnings.length) return [];

  // Skip earnings whose order was cancelled afterwards.
  const live = new Set((await Order.find({ _id: { $in: earnings.map((e) => e.order) }, status: { $ne: 'cancelled' } })
    .select('_id').lean()).map((o) => String(o._id)));

  const byDriver = new Map();
  for (const e of earnings) {
    if (!live.has(String(e.order))) continue;
    const key = String(e.driver);
    if (!byDriver.has(key)) byDriver.set(key, []);
    byDriver.get(key).push(e);
  }

  const created = [];
  for (const [driverId, list] of byDriver) {
    const driver = await Driver.findById(driverId).select('personalInfo bankDetails payoutDetails').lean();
    const bank = driver?.bankDetails || {};
    const items = list.map((e) => ({ ref: e._id, order: e.order, orderId: e.orderId, deliveredAt: e.transactionDate, amount: round2(e.amount) }));
    const settlement = await createSettlement({
      partyType: 'driver', partyId: driverId, partyModel: 'Driver',
      partyName: driver?.personalInfo?.name || 'Driver',
      periodStart, periodEnd, weekLabel: weekLabelOf(periodStart, periodEnd),
      items, itemCount: items.length,
      amount: round2(list.reduce((s, e) => s + e.amount, 0)),
      payTo: {
        accountHolder: bank.accountHolderName || driver?.payoutDetails?.bankAccount?.accountHolder,
        accountNumber: bank.accountNumber || driver?.payoutDetails?.bankAccount?.accountNumber,
        ifscCode: bank.ifscCode || driver?.payoutDetails?.bankAccount?.ifscCode,
        bankName: bank.bankName || driver?.payoutDetails?.bankAccount?.bankName,
        upiId: bank.upiId || driver?.payoutDetails?.upiId,
        phone: driver?.personalInfo?.phone
      }
    }, list.map((e) => e._id), DriverEarning, 'payout_processing');
    if (settlement) created.push(settlement);
  }
  return created;
};

// Emails every active admin the week's payout list.
const notifyAdmins = async (settlements, weekLabel) => {
  if (!settlements.length) return;
  try {
    const Admin = require('../models/admin');
    const admins = await Admin.find({ isActive: true }).select('email').lean();
    const to = admins.map((a) => a.email).filter(Boolean);
    if (!to.length) return;

    const money = (n) => `₹${round2(n).toLocaleString('en-IN')}`;
    const total = settlements.reduce((s, x) => s + x.amount, 0);
    const rows = settlements
      .sort((a, b) => a.partyType.localeCompare(b.partyType) || b.amount - a.amount)
      .map((s) => `<tr><td style="padding:6px 10px">${s.partyType === 'seller' ? 'Seller' : 'Driver'}</td><td style="padding:6px 10px">${s.partyName}</td><td style="padding:6px 10px;text-align:right">${s.itemCount}</td><td style="padding:6px 10px;text-align:right"><b>${money(s.amount)}</b></td></tr>`)
      .join('');
    const emailService = require('./emailServices');
    await emailService.sendEmail({
      from: process.env.EMAIL_USER,
      to: to.join(','),
      subject: `Weekly payouts ready: ${settlements.length} to pay (${money(total)}) — ${weekLabel}`,
      html: `
        <div style="font-family:Arial,sans-serif;color:#111827">
          <h2 style="margin:0 0 8px">Weekly payouts ready</h2>
          <p style="margin:0 0 12px">Week <b>${weekLabel}</b>. Pay these and mark them paid in the admin panel → <b>Weekly Settlements</b>.</p>
          <table style="border-collapse:collapse;border:1px solid #e5e7eb">
            <tr style="background:#f3f4f6"><th style="padding:6px 10px;text-align:left">Type</th><th style="padding:6px 10px;text-align:left">Name</th><th style="padding:6px 10px">Orders</th><th style="padding:6px 10px">Amount</th></tr>
            ${rows}
            <tr style="background:#f9fafb"><td colspan="3" style="padding:6px 10px"><b>Total</b></td><td style="padding:6px 10px;text-align:right"><b>${money(total)}</b></td></tr>
          </table>
        </div>`
    });
  } catch (error) {
    console.error('Settlement admin email failed:', error.message);
  }
};

// Closes the given week (default: last completed week). Safe to run again:
// already-settled items and existing settlements are skipped.
const runWeeklySettlement = async ({ now = new Date(), notify = true } = {}) => {
  const { periodStart, periodEnd } = lastCompletedWeek(now);
  if (periodEnd <= START_DATE) return { periodStart, periodEnd, created: [] };
  const created = [
    ...(await settleSellers(periodStart, periodEnd)),
    ...(await settleDrivers(periodStart, periodEnd))
  ];
  if (notify) await notifyAdmins(created, weekLabelOf(periodStart, periodEnd));
  console.log(`[settlement] ${weekLabelOf(periodStart, periodEnd)}: ${created.length} settlement(s) created`);
  return { periodStart, periodEnd, created };
};

// Admin paid it outside the system: record it and close the underlying items.
const markSettlementPaid = async (settlementId, { paymentMethod, transactionId, notes, adminId }) => {
  const settlement = await Settlement.findOneAndUpdate(
    { _id: settlementId, status: 'pending' },
    { $set: { status: 'paid', paidAt: new Date(), paidBy: adminId, paymentMethod, transactionId, notes } },
    { new: true }
  );
  if (!settlement) return null;

  const ids = settlement.items.map((i) => i.ref);
  if (settlement.partyType === 'seller') {
    await SellerPayout.updateMany(
      { _id: { $in: ids }, settlement: settlement._id },
      { $set: { status: 'paid', paidAt: settlement.paidAt, transactionId, paymentMethod: paymentMethod || 'bank_transfer', remarks: `Weekly settlement ${settlement.weekLabel}` } }
    );
  } else {
    await DriverEarning.updateMany(
      { _id: { $in: ids }, settlement: settlement._id },
      { $set: { status: 'payout_paid', payoutDate: settlement.paidAt, transactionId, ...(paymentMethod && { payoutMethod: paymentMethod }) } }
    );
    await Driver.updateOne(
      { _id: settlement.partyId },
      {
        $inc: { 'earnings.currentBalance': -settlement.amount, 'earnings.pendingPayout': -settlement.amount, 'earnings.totalPayouts': settlement.amount },
        $set: { 'earnings.lastPayoutDate': settlement.paidAt }
      }
    );
  }
  return settlement;
};

module.exports = { runWeeklySettlement, markSettlementPaid, lastCompletedWeek, weekStartOf, weekLabelOf, START_DATE };
