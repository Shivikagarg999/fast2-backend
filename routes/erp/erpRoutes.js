const express = require('express');
const router = express.Router();

const { erpAuth, requireErpAdmin } = require('../../middlewares/erpAuth');
const upload = require('../../middlewares/upload');
const authController = require('../../controllers/erp/authController');
const inventoryController = require('../../controllers/erp/inventoryController');
const orderController = require('../../controllers/erp/orderController');
const returnController = require('../../controllers/erp/returnController');
const settingsController = require('../../controllers/erp/settingsController');
const productController = require('../../controllers/erp/productController');
const categoryController = require('../../controllers/erp/categoryController');
const shopBillingController = require('../../controllers/erp/shopBillingController');

// Auth
router.post('/auth/login', authController.login);
router.get('/auth/me', erpAuth, authController.getMe);

// Shared filter options & drivers
router.get('/filters', erpAuth, inventoryController.getFilterOptions);
router.get('/drivers', erpAuth, orderController.getDriversList);

// Inventory Module
router.get('/inventory', erpAuth, inventoryController.getInventory);
router.get('/inventory/dashboard', erpAuth, inventoryController.getInventoryDashboard);
router.get('/inventory/alerts', erpAuth, inventoryController.getStockAlerts);
router.get('/inventory/stock-logs', erpAuth, inventoryController.getStockLogs);
router.post('/inventory/bulk-update', erpAuth, inventoryController.bulkUpdateStock);
router.post('/inventory/export', erpAuth, inventoryController.exportInventoryCsv);
router.get('/inventory/:productId', erpAuth, inventoryController.getProductDetail);
router.put('/inventory/:productId/stock', erpAuth, inventoryController.updateProductStock);

// Order Fulfillment Module
router.get('/orders', erpAuth, orderController.getOrders);
router.get('/orders/dashboard', erpAuth, orderController.getOrdersDashboard);
router.get('/orders/sla-breaches', erpAuth, orderController.getSlaBreaches);
router.post('/orders/export', erpAuth, orderController.exportOrdersCsv);
router.get('/orders/:orderId', erpAuth, orderController.getOrderDetail);
router.put('/orders/:orderId/status', erpAuth, orderController.updateOrderStatus);
router.put('/orders/:orderId/driver', erpAuth, orderController.assignDriver);
router.post('/orders/:orderId/note', erpAuth, orderController.addOrderNote);

// Returns & Refunds Module
router.get('/returns', erpAuth, returnController.getReturns);
router.post('/returns', erpAuth, returnController.createReturn);
router.get('/returns/:id', erpAuth, returnController.getReturnDetail);
router.put('/returns/:id/approve', erpAuth, requireErpAdmin, returnController.approveReturn);
router.put('/returns/:id/reject', erpAuth, requireErpAdmin, returnController.rejectReturn);

// Product Management Module
router.get('/products', erpAuth, productController.getProducts);
router.get('/products/dashboard', erpAuth, productController.getProductsDashboard);
router.get('/products/bulk-template', erpAuth, productController.getBulkTemplate);
router.post('/products/bulk-upload', erpAuth, upload.single('file'), productController.bulkUploadProducts);
router.post('/products/bulk-action', erpAuth, productController.bulkAction);
router.get('/products/sellers', erpAuth, requireErpAdmin, productController.getSellersList);
router.get('/products/barcode-lookup', erpAuth, productController.lookupBarcode);
router.post('/products/generate-barcodes', erpAuth, productController.generateMissingBarcodes);
router.get('/products/:productId', erpAuth, productController.getProductDetail);
router.post(
  '/products',
  erpAuth,
  upload.fields([{ name: 'images', maxCount: 5 }]),
  productController.createProduct
);
router.put(
  '/products/:productId',
  erpAuth,
  upload.fields([{ name: 'images', maxCount: 5 }]),
  productController.updateProduct
);
router.delete('/products/:productId', erpAuth, productController.deleteProduct);
router.patch('/products/:productId/status', erpAuth, productController.toggleProductStatus);
router.get('/products/:productId/analytics', erpAuth, productController.getProductAnalytics);

// Categories & Subcategories
router.get('/categories', erpAuth, categoryController.getCategories);
router.post('/categories', erpAuth, requireErpAdmin, categoryController.createCategory);
router.put('/categories/reorder', erpAuth, requireErpAdmin, categoryController.reorderCategories);
router.put('/categories/:id', erpAuth, requireErpAdmin, categoryController.updateCategory);
router.delete('/categories/:id', erpAuth, requireErpAdmin, categoryController.deleteCategory);
router.get('/subcategories', erpAuth, categoryController.getSubcategories);
router.post('/subcategories', erpAuth, requireErpAdmin, categoryController.createSubcategory);
router.put('/subcategories/:id', erpAuth, requireErpAdmin, categoryController.updateSubcategory);
router.delete('/subcategories/:id', erpAuth, requireErpAdmin, categoryController.deleteSubcategory);

// Shop Billing — a shop's own counter sales, purchases & expenses (kept separate from GMKart orders)
router.get('/shop-billing/summary', erpAuth, shopBillingController.getSummary);
router.get('/shop-billing/profile', erpAuth, shopBillingController.getProfile);
router.put('/shop-billing/profile', erpAuth, shopBillingController.updateProfile);
router.get('/shop-billing/bills', erpAuth, shopBillingController.getBills);
router.post('/shop-billing/bills', erpAuth, shopBillingController.createBill);
router.get('/shop-billing/bills/:id', erpAuth, shopBillingController.getBillDetail);
router.post('/shop-billing/bills/:id/payments', erpAuth, shopBillingController.addBillPayment);
router.put('/shop-billing/bills/:id/cancel', erpAuth, shopBillingController.cancelBill);
router.get('/shop-billing/purchases', erpAuth, shopBillingController.getPurchases);
router.post('/shop-billing/purchases', erpAuth, shopBillingController.createPurchase);
router.get('/shop-billing/purchases/:id', erpAuth, shopBillingController.getPurchaseDetail);
router.post('/shop-billing/purchases/:id/payments', erpAuth, shopBillingController.addPurchasePayment);
router.delete('/shop-billing/purchases/:id', erpAuth, shopBillingController.deletePurchase);
router.get('/shop-billing/expenses', erpAuth, shopBillingController.getExpenses);
router.post('/shop-billing/expenses', erpAuth, shopBillingController.createExpense);
router.put('/shop-billing/expenses/:id', erpAuth, shopBillingController.updateExpense);
router.delete('/shop-billing/expenses/:id', erpAuth, shopBillingController.deleteExpense);

// Procurement (vendors, purchase orders, GRN, vendor payments, item master)
router.use('/procurement', require('./procurementRoutes'));

// Settings
router.get('/settings', erpAuth, settingsController.getSettings);
router.put('/settings', erpAuth, settingsController.updateSettings);

module.exports = router;
