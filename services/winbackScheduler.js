const cron = require('node-cron');
const User = require('../models/user');
const Order = require('../models/order');
const NotificationTemplate = require('../models/notificationTemplate');
const { sendNotification } = require('./notificationService');
const whatsappService = require('./whatsappService');
const { getTemplateByKey, renderTemplateString } = require('./notificationTemplateService');

const sendWinback = async (user, template) => {
    const vars = { name: user.name || 'there' };
    const title = renderTemplateString(template?.title || 'We miss you! 💛', vars).slice(0, 120);
    const body = renderTemplateString(
        template?.body || "Hi {{name}}, it's been a while! Come back and enjoy fresh groceries delivered fast on GMKart.",
        vars
    ).slice(0, 500);

    if (user.fcmToken) {
        try {
            await sendNotification(user._id, title, body, 'promo');
        } catch (error) {
            console.error(`Win-back push failed for ${user._id}:`, error.message);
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
            console.error(`Win-back WhatsApp failed for ${user._id}:`, error.message);
        }
    }
};

const sweep = async ({ manual = false, ignoreCooldown = false } = {}) => {
    const template = await getTemplateByKey('winback', { bypassCache: true });
    if (!manual && template && template.isEnabled === false) {
        return { sentCount: 0, skipped: true };
    }

    const inactiveAfterDays = Math.max(1, Number(template?.inactiveAfterDays) || 14);
    const cooldownDays = Math.max(0, Number(template?.cooldownDays ?? 14));

    const now = Date.now();
    const inactiveCutoff = new Date(now - inactiveAfterDays * 24 * 60 * 60 * 1000);
    const cooldownCutoff = new Date(now - cooldownDays * 24 * 60 * 60 * 1000);

    // Only target customers who have ordered before but gone quiet -- not
    // brand-new signups who simply haven't had time to place a first order.
    const everOrderedUserIds = await Order.distinct('user', {});
    const recentlyActiveUserIds = await Order.distinct('user', { createdAt: { $gte: inactiveCutoff } });
    const recentlyActiveSet = new Set(recentlyActiveUserIds.map((id) => id.toString()));
    const inactiveUserIds = everOrderedUserIds.filter((id) => !recentlyActiveSet.has(id.toString()));

    if (!inactiveUserIds.length) {
        if (manual) {
            await NotificationTemplate.updateOne(
                { key: 'winback' },
                { $set: { lastRunAt: new Date(), lastSentCount: 0 } }
            ).catch(() => {});
        }
        return { sentCount: 0 };
    }

    const query = {
        _id: { $in: inactiveUserIds },
        role: 'user'
    };
    if (!ignoreCooldown && cooldownDays > 0) {
        query.$or = [
            { lastWinbackSentAt: null },
            { lastWinbackSentAt: { $lte: cooldownCutoff } }
        ];
    }

    const users = await User.find(query).select('name phone fcmToken');

    let sentCount = 0;
    for (const user of users) {
        await sendWinback(user, template);
        sentCount += 1;
        user.lastWinbackSentAt = new Date();
        await user.save();
    }

    if (sentCount > 0 || manual) {
        await NotificationTemplate.updateOne(
            { key: 'winback' },
            { $set: { lastRunAt: new Date(), lastSentCount: sentCount } }
        ).catch(() => {});
    }

    return { sentCount };
};

let started = false;

const startWinbackScheduler = () => {
    if (started) return;
    started = true;
    // Exact time of day doesn't matter (the cooldown is what prevents
    // repeat sends), so run every 6 hours rather than depend on server timezone.
    cron.schedule('0 */6 * * *', () => {
        sweep().catch((error) => console.error('Win-back sweep failed:', error));
    });
    console.log('💛 Win-back scheduler started (checks every 6 hours)');
};

module.exports = { startWinbackScheduler, sweep };
