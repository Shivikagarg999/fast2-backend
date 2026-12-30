const express = require('express');
const router = express.Router();
const { erpAuth } = require('../../middlewares/erpAuth');
const gl = require('../../controllers/erp/glController');

router.use(erpAuth);

router.get('/accounts', gl.listAccounts);
router.post('/accounts', gl.saveAccount);
router.put('/accounts/:id', gl.saveAccount);
router.delete('/accounts/:id', gl.deleteAccount);

router.get('/ledger', gl.getAccountLedger);
router.get('/trial-balance', gl.trialBalance);
router.get('/balance-sheet', gl.balanceSheet);
router.get('/audit-logs', gl.listAuditLogs);

router.get('/journals', gl.listJournals);
router.post('/journals', gl.createJournal);
router.post('/journals/:id/cancel', gl.cancelJournal);

router.get('/taxes', gl.listTaxes);
router.post('/taxes', gl.saveTax);
router.put('/taxes/:id', gl.saveTax);
router.delete('/taxes/:id', gl.deleteTax);

router.get('/bank-reconciliation', gl.bankReconciliation);
router.post('/bank-reconciliation/toggle', gl.toggleReconcile);

module.exports = router;
