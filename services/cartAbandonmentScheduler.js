const cron = require('node-cron');
const Cart = require('../models/cart');
const NotificationTemplate = require('../models/notificationTemplate');
const { sendNotification } = require('./notificationService');
const whatsappService = require('./whatsappService');
const {
    getTemplateByKey,
    ensureSeededOnce,
    renderTemplateString
} = require('./notificationTemplateService');

// WhatsApp send is wrapped separately from push so a missing/unapproved
// template never blocks the (free, no-approval-needed) push reminder.
const sendReminder = async (user, itemCount, template) => {
    const vars = {
        name: user.name || 'there',
        itemCount
    };
    const title = renderTemplateString(template?.title || 'Your cart is waiting! 🛒', vars).slice(0, 120);
    const body = renderTemplateString(
        template?.body || 'Hi {{name}}, you left items in your cart. Complete your order before they run out!',
        vars
    ).slice(0, 500);

    if (user.fcmToken) {
        try {
            await sendNotification(user._id, title, body, 'promo');
        } catch (error) {
            console.error(`Cart abandonment push failed for ${user._id}:`, error.message);
        }
    }

    if (user.phone && template?.whatsappEnabled !== false && template?.whatsappTemplateName) {
        try {
            await whatsappService.sendTemplate(
                user.phone,
                template.whatsappTemplateName,
                template.whatsappLanguage || 'en_US',
                [user.name || 'there']
            );
        } catch (error) {
            console.error(`Cart abandonment WhatsApp failed for ${user._id}:`, error.message);
        }
    }
};

const sweep = async ({ manual = false, ignoreCooldown = false } = {}) => {
    const template = await getTemplateByKey('cart_abandonment', { bypassCache: true });
    if (!manual && template && template.isEnabled === false) {
        return { sentCount: 0, skipped: true };
    }

    const abandonAfterMinutes = Math.max(1, Number(template?.abandonAfterMinutes) || 60);
    const sweepWindowMinutes = Math.max(5, Number(template?.sweepWindowMinutes) || 60);
    const cooldownHours = Math.max(0, Number(template?.cooldownHours ?? 24));

    const now = Date.now();
    const staleBefore = new Date(now - abandonAfterMinutes * 60 * 1000);
    const windowStart = new Date(staleBefore.getTime() - sweepWindowMinutes * 60 * 1000);
    const cooldownCutoff = new Date(now - cooldownHours * 60 * 60 * 1000);

    const query = {
        'items.0': { $exists: true },
        updatedAt: { $gte: windowStart, $lte: staleBefore }
    };
    if (!ignoreCooldown && cooldownHours > 0) {
        query.$or = [
            { lastAbandonReminderAt: null },
            { lastAbandonReminderAt: { $lte: cooldownCutoff } }
        ];
    }

    const carts = await Cart.find(query).populate('user', 'name phone fcmToken role');

    let sentCount = 0;
    for (const cart of carts) {
        const user = cart.user;
        if (!user || user.role !== 'user') continue;

        await sendReminder(user, cart.items?.length || 1, template);
        sentCount += 1;

        cart.lastAbandonReminderAt = new Date();
        await cart.save();
    }

    if (sentCount > 0 || manual) {
        await NotificationTemplate.updateOne(
            { key: 'cart_abandonment' },
            { $set: { lastRunAt: new Date(), lastSentCount: sentCount } }
        ).catch(() => {});
    }

    return { sentCount };
};

let started = false;

const startCartAbandonmentScheduler = () => {
    if (started) return;
    started = true;
    ensureSeededOnce().catch((err) => console.error('Failed to seed notification templates:', err.message));
    cron.schedule('*/15 * * * *', () => {
        sweep().catch((error) => console.error('Cart abandonment sweep failed:', error));
    });
    console.log('🛒 Cart abandonment scheduler started (checks every 15 minutes)');
};

module.exports = { startCartAbandonmentScheduler, sweep };
