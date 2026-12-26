const express = require('express');
const router = express.Router();
const { erpAuth } = require('../../middlewares/erpAuth');
const upload = require('../../middlewares/upload');
const vendors = require('../../controllers/erp/procurement/vendorController');
const items = require('../../controllers/erp/procurement/itemController');
const pos = require('../../controllers/erp/procurement/poController');
const grns = require('../../controllers/erp/procurement/grnController');
const reports = require('../../controllers/erp/procurement/reportController');
const masters = require('../../controllers/erp/procurement/masterController');
const returns = require('../../controllers/erp/procurement/returnController');
const customers = require('../../controllers/erp/procurement/customerController');
const sourcing = require('../../controllers/erp/procurement/sourcingController');
const banks = require('../../controllers/erp/procurement/bankController');

// Procurement: vendors → purchase orders → goods receipts → vendor payments.
// Admin login = GMKart central; seller login = that seller's own data.
router.use(erpAuth);

router.get('/summary', reports.summary);
router.post('/documents', upload.single('file'), reports.uploadDocument);

// Company / Branch / HSN-SAC / UOM / GST masters
router.get('/company', masters.getCompany);
router.put('/company', masters.saveCompany);
router.get('/branches', masters.listBranches);
for (const kind of ['hsn', 'uom', 'gst']) {
  router.get(`/masters/${kind}`, masters.listMaster(kind));
  router.post(`/masters/${kind}`, masters.saveMaster(kind));
  router.put(`/masters/${kind}/:id`, masters.saveMaster(kind));
  router.delete(`/masters/${kind}/:id`, masters.deleteMaster(kind));
}

// Bank / cash accounts
router.get('/bank-accounts', banks.listAccounts);
router.post('/bank-accounts', banks.saveAccount);
router.put('/bank-accounts/:id', banks.saveAccount);
router.delete('/bank-accounts/:id', banks.deleteAccount);
router.get('/bank-accounts/:id/statement', banks.statement);
router.post('/bank-entries', banks.createEntry);
router.post('/bank-entries/:id/cancel', banks.cancelEntry);

// Customers & sales (read from GMKart orders and shop bills)
router.get('/customers', customers.listCustomers);
router.get('/customers/:id', customers.getCustomer);
router.get('/sales-invoices', customers.salesInvoices);
router.get('/customer-receipts', customers.customerReceipts);
router.get('/reports/receivables', customers.receivables);

// Vendor master
router.get('/vendors', vendors.listVendors);
router.get('/vendors/options', vendors.vendorOptions);
router.post('/vendors', vendors.createVendor);
router.get('/vendors/:id', vendors.getVendor);
router.put('/vendors/:id', vendors.updateVendor);
router.patch('/vendors/:id/status', vendors.setVendorStatus);
router.delete('/vendors/:id', vendors.deleteVendor);
router.get('/vendors/:id/ledger', vendors.vendorLedger);
router.post('/vendors/:id/apply-advance', grns.applyAdvance);

// Item master (GMKart products)
router.get('/items', items.listItems);
router.get('/items/catalog', items.listCatalog);
router.post('/items/sync-catalog', items.syncFromCatalog);
router.get('/items/export', items.exportItems);
router.get('/items/template', items.itemTemplate);
router.post('/items/import', upload.single('file'), items.importItems);
router.post('/items/bulk', items.bulkUpdateItems);
router.put('/items/:productId', items.updateItem);

// Purchase requests (indents)
router.get('/purchase-requests', sourcing.listPrs);
router.post('/purchase-requests', sourcing.createPr);
router.get('/purchase-requests/:id', sourcing.getPr);
router.put('/purchase-requests/:id', sourcing.updatePr);
router.delete('/purchase-requests/:id', sourcing.deletePr);
router.post('/purchase-requests/:id/submit', sourcing.submitPr);
router.post('/purchase-requests/:id/approve', sourcing.approvePr);
router.post('/purchase-requests/:id/reject', sourcing.rejectPr);
router.post('/purchase-requests/:id/cancel', sourcing.cancelPr);

// RFQ, quotations, comparison, vendor selection
router.get('/rfqs', sourcing.listRfqs);
router.post('/rfqs', sourcing.createRfq);
router.get('/rfqs/:id', sourcing.getRfq);
router.put('/rfqs/:id', sourcing.updateRfq);
router.post('/rfqs/:id/send', sourcing.sendRfq);
router.post('/rfqs/:id/vendors/:vendorId/quotation', sourcing.saveQuotation);
router.post('/rfqs/:id/vendors/:vendorId/decline', sourcing.declineQuotation);
router.post('/rfqs/:id/select', sourcing.selectVendor);
router.post('/rfqs/:id/approve-selection', sourcing.approveSelection);
router.post('/rfqs/:id/reject-selection', sourcing.rejectSelection);
router.post('/rfqs/:id/create-po', sourcing.createPoFromRfq);
router.post('/rfqs/:id/cancel', sourcing.cancelRfq);

// Purchase orders
router.get('/purchase-orders', pos.listPos);
router.post('/purchase-orders', pos.createPo);
router.get('/purchase-orders/:id', pos.getPo);
router.put('/purchase-orders/:id', pos.updatePo);
router.delete('/purchase-orders/:id', pos.deletePo);
router.post('/purchase-orders/:id/submit', pos.submitPo);
router.post('/purchase-orders/:id/approve', pos.approvePo);
router.post('/purchase-orders/:id/sent', pos.markSent);
router.post('/purchase-orders/:id/cancel', pos.cancelPo);
router.post('/purchase-orders/:id/close', pos.closePo);
router.post('/purchase-orders/:id/duplicate', pos.duplicatePo);
router.post('/purchase-orders/:id/complete', pos.completePo);

// Goods receipts (GRN = vendor bill)
router.get('/grns', grns.listGrns);
router.post('/grns', grns.createGrn);
router.get('/grns/:id', grns.getGrn);
router.post('/grns/:id/cancel', grns.cancelGrn);
router.post('/grns/:id/approve-match', grns.approveMatch);

// Purchase returns (debit notes)
router.get('/purchase-returns', returns.listReturns);
router.post('/purchase-returns', returns.createReturn);
router.get('/purchase-returns/:id', returns.getReturn);
router.post('/purchase-returns/:id/cancel', returns.cancelReturn);

// Vendor payments
router.get('/payments', grns.listPayments);
router.post('/payments', grns.createPayment);
router.post('/payments/:id/cancel', grns.cancelPayment);

// Reports
router.get('/reports/payables', reports.payables);
router.get('/reports/stock-valuation', reports.stockValuation);
router.get('/reports/margin', reports.marginReport);
router.get('/reports/reorder', reports.reorderSuggestions);
router.get('/reports/purchase-register', reports.purchaseRegister);

module.exports = router;
