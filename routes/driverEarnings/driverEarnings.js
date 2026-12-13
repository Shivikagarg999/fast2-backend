const express = require('express');
const { 
  getEarningsBreakdown, 
  getEarningsSummary,
  getAllEarnings,
  getEarningsAnalytics,
  getDriverEarningsDetail,
  markAsPaid,
  getPendingPayouts
} = require('../../controllers/driverEarnings/driverEarnings');
const { authenticateToken } = require('../../middlewares/driverAuth');
const { adminAuth } = require('../../middlewares/adminAuth');
const router = express.Router();

router.get('/earnings', authenticateToken, getEarningsBreakdown);
router.get('/earnings/summary', authenticateToken, getEarningsSummary);
router.get('/admin/earnings', adminAuth, getAllEarnings);
router.get('/admin/earnings/analytics', adminAuth, getEarningsAnalytics);
router.get('/admin/earnings/driver/:driverId', adminAuth, getDriverEarningsDetail);
router.get('/admin/earnings/pending', adminAuth, getPendingPayouts);
router.patch('/admin/earnings/:earningId/mark-paid', adminAuth, markAsPaid);

module.exports = router;