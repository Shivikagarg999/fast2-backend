const express = require('express');
const router = express.Router();
const dashboardController = require('../../controllers/dashboard/dashboardControllers');

router.get('/overview', dashboardController.getDashboardOverview);
router.get('/daily-sales', dashboardController.getDailySales);
router.get('/top-sellers', dashboardController.getTopSellers);

module.exports = router;