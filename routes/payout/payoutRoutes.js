const express = require('express');
const router = express.Router();
const payoutController = require('../../controllers/payout/payout');
const sellerAuth= require('../../middlewares/sellerAuth');
const { adminAuth } = require('../../middlewares/adminAuth');

router.get('/seller/my-payouts', sellerAuth, payoutController.getSellerOwnPayouts);
router.get('/seller/my-payout-details', sellerAuth, payoutController.getSellerOwnPayoutDetails);
router.post('/seller/request-payout', sellerAuth, payoutController.requestPayout);
router.get('/seller-payouts', adminAuth, payoutController.getSellerPayouts);
router.put('/bulk-payout/:sellerId', adminAuth, payoutController.processBulkPayout);
router.put('/seller-payouts/:id/status', adminAuth, payoutController.updateSellerPayoutStatus);
router.get('/summary', adminAuth, payoutController.getPayoutSummary);
router.get('/seller/:sellerId', adminAuth, payoutController.getSellerPayoutDetails);

module.exports = router;