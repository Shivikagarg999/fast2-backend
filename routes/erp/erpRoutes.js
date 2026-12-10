const express = require('express');
const router = express.Router();

const { erpAuth, requireErpAdmin } = require('../../middlewares/erpAuth');
const authController = require('../../controllers/erp/authController');
const inventoryController = require('../../controllers/erp/inventoryController');
const orderController = require('../../controllers/erp/orderController');
const returnController = require('../../controllers/erp/returnController');
const settingsController = require('../../controllers/erp/settingsController');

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

// Settings
router.get('/settings', erpAuth, settingsController.getSettings);
router.put('/settings', erpAuth, settingsController.updateSettings);

module.exports = router;
