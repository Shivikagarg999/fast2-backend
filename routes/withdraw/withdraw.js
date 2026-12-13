const express = require("express");
const router = express.Router();
const { authenticateToken } = require("../../middlewares/driverAuth");
const { adminAuth } = require("../../middlewares/adminAuth");
const {
  requestWithdraw,
  getWithdrawHistory,
  updateWithdrawStatus,
} = require("../../controllers/withdraw/withdraw");

router.post("/request", authenticateToken, requestWithdraw);
router.get("/history", authenticateToken, getWithdrawHistory);

router.patch("/:id/status", adminAuth, updateWithdrawStatus);

module.exports = router;
