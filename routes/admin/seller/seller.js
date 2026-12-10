const express = require('express');
const router = express.Router();
const {
  createSeller,
  updateSellerApproval,
  getAllSellers,
  getSellerById,
  updateSellerDetails,
  toggleSellerStatus,
  getSellerStats,
  getSellerPassword,
  resetSellerPassword,
  deleteSeller,
} = require('../../../controllers/admin/seller/seller');

// Mounted at /api/admin/seller.
// Legacy paths include /sellers or /seller prefix (SellerPage uses them).
// PasswordPage calls /:sellerId/password directly (no prefix).
// Both patterns are kept so nothing breaks.

router.post('/sellers/create', createSeller);
router.get('/sellers', getAllSellers);
router.get('/sellers/stats', getSellerStats);

router.get('/seller/:sellerId', getSellerById);
router.patch('/seller/:sellerId/approval', updateSellerApproval);
router.patch('/seller/:sellerId/status', toggleSellerStatus);
router.put('/seller/:sellerId', updateSellerDetails);
router.delete('/seller/:sellerId', deleteSeller);
router.get('/seller/:sellerId/password', getSellerPassword);
router.patch('/seller/:sellerId/password', resetSellerPassword);

// Clean aliases (no prefix) — used by PasswordPage and future code.
router.get('/:sellerId/password', getSellerPassword);
router.patch('/:sellerId/password', resetSellerPassword);

module.exports = router;