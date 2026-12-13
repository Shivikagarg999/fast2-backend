const mongoose = require('mongoose');
const Settlement = require('../../../models/settlement');
const { runWeeklySettlement, markSettlementPaid } = require('../../../services/settlementService');

// GET /api/admin/settlements?status=pending&partyType=seller&page=1&limit=20
exports.listSettlements = async (req, res) => {
  try {
    const { status, partyType, page = 1, limit = 20 } = req.query;
    const filter = {};
    if (['pending', 'paid'].includes(status)) filter.status = status;
    if (['seller', 'driver'].includes(partyType)) filter.partyType = partyType;

    const skip = (Math.max(1, parseInt(page)) - 1) * parseInt(limit);
    const [settlements, total, pendingAgg] = await Promise.all([
      Settlement.find(filter).select('-items').sort({ periodStart: -1, status: 1, amount: -1 }).skip(skip).limit(parseInt(limit)).lean(),
      Settlement.countDocuments(filter),
      Settlement.aggregate([{ $match: { status: 'pending' } }, { $group: { _id: '$partyType', count: { $sum: 1 }, amount: { $sum: '$amount' } } }])
    ]);

    const pending = { seller: { count: 0, amount: 0 }, driver: { count: 0, amount: 0 } };
    for (const p of pendingAgg) pending[p._id] = { count: p.count, amount: Math.round(p.amount * 100) / 100 };

    res.json({
      success: true,
      settlements,
      pending,
      pagination: { total, page: parseInt(page), limit: parseInt(limit), pages: Math.ceil(total / limit) }
    });
  } catch (error) {
    console.error('List settlements error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /api/admin/settlements/:id
exports.getSettlement = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid settlement id' });
    }
    const settlement = await Settlement.findById(req.params.id).populate('paidBy', 'name email').lean();
    if (!settlement) return res.status(404).json({ success: false, message: 'Settlement not found' });
    res.json({ success: true, settlement });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /api/admin/settlements/:id/mark-paid  { paymentMethod, transactionId, notes }
exports.markPaid = async (req, res) => {
  try {
    const { paymentMethod, transactionId, notes } = req.body || {};
    if (!['bank_transfer', 'upi', 'cash'].includes(paymentMethod)) {
      return res.status(400).json({ success: false, message: 'Choose how it was paid: bank_transfer, upi or cash' });
    }
    if (paymentMethod !== 'cash' && !String(transactionId || '').trim()) {
      return res.status(400).json({ success: false, message: 'Transaction ID / UTR is required' });
    }
    const settlement = await markSettlementPaid(req.params.id, {
      paymentMethod,
      transactionId: String(transactionId || '').trim() || undefined,
      notes,
      adminId: req.admin?._id
    });
    if (!settlement) {
      return res.status(409).json({ success: false, message: 'Settlement not found or already paid' });
    }
    res.json({ success: true, message: 'Marked as paid', settlement });
  } catch (error) {
    console.error('Mark settlement paid error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /api/admin/settlements/run — close last week now (normally automatic
// every Monday). Safe to repeat.
exports.runNow = async (req, res) => {
  try {
    const { created, periodStart, periodEnd } = await runWeeklySettlement();
    res.json({ success: true, created: created.length, periodStart, periodEnd });
  } catch (error) {
    console.error('Run settlement error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};
