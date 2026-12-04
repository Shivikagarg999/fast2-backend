const express = require('express');
const router = express.Router();
const { adminAuth } = require('../../middlewares/adminAuth');
const {
    sendNotificationCampaign,
    getNotificationCampaigns
} = require('../../controllers/admin/notification/adminNotificationController');
const {
    createScheduledNotification,
    getScheduledNotifications,
    setScheduledNotificationStatus,
    deleteScheduledNotification
} = require('../../controllers/admin/notification/scheduledNotificationController');
const {
    getPromoRules,
    updatePromoRule,
    runPromoRuleNow
} = require('../../controllers/admin/notification/promoRuleController');
const {
    getNotificationTemplates,
    updateNotificationTemplate,
    resetNotificationTemplate,
    runRetentionTemplateNow
} = require('../../controllers/admin/notification/notificationTemplateController');

router.post('/send', adminAuth, sendNotificationCampaign);
router.get('/campaigns', adminAuth, getNotificationCampaigns);

router.post('/schedule', adminAuth, createScheduledNotification);
router.get('/scheduled', adminAuth, getScheduledNotifications);
router.patch('/scheduled/:id/status', adminAuth, setScheduledNotificationStatus);
router.delete('/scheduled/:id', adminAuth, deleteScheduledNotification);

// Editable automated order-nudge rules (Free Delivery, Wallet Credit, Coupon)
router.get('/promo-rules', adminAuth, getPromoRules);
router.put('/promo-rules/:key', adminAuth, updatePromoRule);
router.post('/promo-rules/:key/run', adminAuth, runPromoRuleNow);

// Editable retention & system notification templates (Cart Abandonment, Win-Back, Order, Payment, Driver, Welcome)
router.get('/templates', adminAuth, getNotificationTemplates);
router.put('/templates/:key', adminAuth, updateNotificationTemplate);
router.post('/templates/:key/reset', adminAuth, resetNotificationTemplate);
router.post('/templates/:key/run', adminAuth, runRetentionTemplateNow);

module.exports = router;
