const express = require('express');
const router = express.Router();
const driverPayoutController = require('../../controllers/driverPayout/driverPayout');
const { authenticateToken } = require('../../middlewares/driverAuth');
const { adminAuth } = require('../../middlewares/adminAuth');

router.get('/my-payouts', authenticateToken, driverPayoutController.getMyPayouts);
router.get('/driver-payouts', adminAuth, driverPayoutController.getDriverPayouts);
router.get('/driver-payouts/:payoutId', adminAuth, driverPayoutController.getDriverPayoutDetails);
router.get('/driver-earnings', adminAuth, driverPayoutController.getDriverEarnings);
router.put('/driver-payouts/:payoutId/status', adminAuth, driverPayoutController.updatePayoutStatus);
router.post('/driver-payouts/create', adminAuth, driverPayoutController.createDriverPayout);
router.get('/driver-payouts-summary', adminAuth, driverPayoutController.getPayoutSummary);
router.get('/driver/:driverId', adminAuth, driverPayoutController.getDriverById);

module.exports = router;