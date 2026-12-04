const admin = require('../config/firebase');
const Notification = require('../models/notification');
const User = require('../models/user');
const { resolveNotification } = require('./notificationTemplateService');

/**
 * Send a notification (In-App + Push)
 * @param {string} userId - Target user ID
 * @param {string} title - Notification title
 * @param {string} body - Notification body
 * @param {string} type - 'order' | 'payment' | 'delivery' | 'promo' | 'system'
 * @param {string} referenceId - Related ID (OrderId, etc.)
 * @param {object} data - Additional data payload for push
 */
exports.sendNotification = async (userId, title, body, type = 'system', referenceId = null, data = {}) => {
    try {
        // 1. Save In-App Notification
        const notification = await Notification.create({
            user: userId,
            title,
            body,
            type,
            referenceId,
            isRead: false
        });

        // 2. Send Push Notification (if token exists)
        const user = await User.findById(userId).select('fcmToken');

        if (user && user.fcmToken) {
            // Ensure data values are strings for FCM
            const strData = {};
            for (const key in data) {
                strData[key] = String(data[key]);
            }
            // Add standard fields to data
            strData.type = type;
            strData.click_action = 'FLUTTER_NOTIFICATION_CLICK'; // or logic for frontend routing
            if (referenceId) strData.referenceId = String(referenceId);

            const message = {
                token: user.fcmToken,
                notification: {
                    title,
                    body
                },
                data: strData
            };

            if (admin && admin.apps.length > 0) {
                await admin.messaging().send(message);
                // console.log(`Push sent to ${userId}`);
            } else {
                console.warn(`Push skipped for ${userId}: Firebase Admin is not initialized`);
            }
        } else {
            console.warn(`Push skipped for ${userId}: user has no fcmToken`);
        }

        return notification;
    } catch (error) {
        console.error(`Error sending notification to ${userId}:`, error.code || error.message, error.message);
        // Don't crash the main flow if notification fails
    }
};

const STATUS_TEMPLATE_MAP = {
    confirmed: 'order_confirmed',
    packed: 'order_packed',
    'out-of-delivery': 'order_out_for_delivery',
    out_for_delivery: 'order_out_for_delivery',
    delivered: 'order_delivered',
    cancelled: 'order_cancelled',
};

/**
 * Send a notification rendered from an admin-editable NotificationTemplate.
 * No-ops if the admin has disabled that template.
 */
exports.sendTemplatedNotification = async (
    userId,
    templateKey,
    vars = {},
    type = 'system',
    referenceId = null,
    data = {}
) => {
    const resolved = await resolveNotification(templateKey, vars);
    if (!resolved || !resolved.isEnabled) return null;
    return exports.sendNotification(userId, resolved.title, resolved.body, type, referenceId, data);
};

/**
 * Helper: Notification for Order Status Change
 */
exports.notifyOrderStatus = async (userId, orderId, status) => {
    const templateKey = STATUS_TEMPLATE_MAP[status] || 'order_status_default';
    await exports.sendTemplatedNotification(
        userId,
        templateKey,
        { orderId, status },
        'order',
        orderId,
        { orderId, status }
    );
};
