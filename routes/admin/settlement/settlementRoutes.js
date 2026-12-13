const express = require('express');
const router = express.Router();
const { adminAuth } = require('../../../middlewares/adminAuth');
const c = require('../../../controllers/admin/settlement/settlementController');

router.get('/', adminAuth, c.listSettlements);
router.post('/run', adminAuth, c.runNow);
router.get('/:id', adminAuth, c.getSettlement);
router.post('/:id/mark-paid', adminAuth, c.markPaid);

module.exports = router;
