const express = require('express');
const router = express.Router();
const { erpAuth } = require('../../middlewares/erpAuth');
const store = require('../../controllers/erp/storeController');

router.use(erpAuth);

router.post('/opening', store.saveProductOpening);
router.get('/issues', store.listIssues);
router.post('/issues', store.createIssue);
router.get('/stock-aging', store.stockAging);
router.get('/grn-register', store.grnItemRegister);
router.get('/stock-statement', store.stockStatement);

module.exports = router;
