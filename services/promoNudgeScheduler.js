const cron = require('node-cron');
const PromoNotificationRule = require('../models/promoNotificationRule');
const User = require('../models/user');
const AppConfig = require('../models/appConfig');
const Coupon = require('../models/coupon');
const NotificationCampaign = require('../models/notificationCampaign');
const { sendNotification } = require('./notificationService');

const DEFAULT_RULES = [
  {
    key: 'free_delivery',
    label: 'Free Delivery Nudge',
    description: 'Reminds customers about free delivery threshold so they place an order.',
    isEnabled: false,
    title: '🚚 Free Delivery Unlocked! Order Now',
    body: 'Hi {{name}}, enjoy FREE delivery on orders above ₹{{threshold}}! Fresh groceries delivered fast on GMKart.',
    scheduledTime: '11:00',
    cooldownDays: 3,
    minWalletAmount: 0,
    couponCodeOverride: ''
  },
  {
    key: 'wallet_balance',
    label: 'Wallet Credit Reminder',
    description: 'Targets only customers who have money in their GMKart wallet.',
    isEnabled: false,
    title: '💰 ₹{{wallet}} waiting in your GMKart Wallet!',
    body: 'Hi {{name}}, aapne ₹{{wallet}} jeete hain! Unse apna agla grocery order place karein aur instant bachat karein.',
    scheduledTime: '17:30',
    cooldownDays: 3,
    minWalletAmount: 1,
    couponCodeOverride: ''
  },
  {
    key: 'coupon_offer',
    label: 'Coupon Discount Nudge',
    description: 'Promotes an active coupon code (auto-picked or custom) to drive orders.',
    isEnabled: false,
    title: '🎟️ Use Coupon {{couponCode}} & Save!',
    body: 'Hi {{name}}, code {{couponCode}} se {{discount}} OFF paayein apne agle GMKart order par. Abhi order karein!',
    scheduledTime: '19:30',
    cooldownDays: 3,
    minWalletAmount: 0,
    couponCodeOverride: ''
  }
];

const getOrSeedRules = async () => {
  for (const def of DEFAULT_RULES) {
    await PromoNotificationRule.updateOne(
      { key: def.key },
      { $setOnInsert: def },
      { upsert: true }
    );
  }
  return PromoNotificationRule.find({ key: { $in: DEFAULT_RULES.map((r) => r.key) } }).lean();
};

const renderTemplate = (template, vars) =>
  String(template || '').replace(/\{\{(\w+)\}\}/g, (_, k) =>
    vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''
  );

const formatCouponDiscount = (coupon) => {
  if (!coupon) return 'extra';
  if (coupon.benefitType === 'free_quantity') return 'FREE item';
  if (coupon.discountType === 'percentage') return `${coupon.discountValue}%`;
  return `₹${coupon.discountValue}`;
};

const resolveContextVars = async (rule) => {
  const appConfig = await AppConfig.findOne({ app: 'customer' }).lean();
  const threshold = appConfig?.freeDeliveryThreshold ?? 199;

  const now = new Date();
  let coupon = null;
  if (rule.couponCodeOverride) {
    coupon = await Coupon.findOne({ code: rule.couponCodeOverride, isActive: true }).lean();
  }
  if (!coupon) {
    coupon = await Coupon.findOne({
      isActive: true,
      startDate: { $lte: now },
      endDate: { $gte: now }
    })
      .sort({ discountValue: -1, createdAt: -1 })
      .lean();
  }

  return {
    threshold,
    couponCode: rule.couponCodeOverride || coupon?.code || 'GMKART',
    discount: formatCouponDiscount(coupon)
  };
};

const executeRule = async (ruleKey, { ignoreCooldown = false, adminId = null } = {}) => {
  await getOrSeedRules();
  const rule = await PromoNotificationRule.findOne({ key: ruleKey });
  if (!rule) throw new Error(`Unknown promo rule: ${ruleKey}`);

  const ctx = await resolveContextVars(rule);
  const cooldownMs = Math.max(Number(rule.cooldownDays) || 0, 0) * 24 * 60 * 60 * 1000;
  const cooldownCutoff = new Date(Date.now() - cooldownMs);
  const sentField = `promoNudgeSentAt.${rule.key}`;

  const query = { role: 'user' };
  if (rule.key === 'wallet_balance') {
    query.wallet = { $gte: Math.max(Number(rule.minWalletAmount) || 1, 1) };
  }
  if (!ignoreCooldown && cooldownMs > 0) {
    query.$or = [{ [sentField]: null }, { [sentField]: { $lte: cooldownCutoff } }];
  }

  const users = await User.find(query).select('_id name wallet fcmToken').lean();

  let sentCount = 0;
  let pushSent = 0;
  let pushFailed = 0;

  for (const user of users) {
    const vars = {
      name: user.name || 'Friend',
      wallet: Math.round(Number(user.wallet) || 0),
      threshold: ctx.threshold,
      couponCode: ctx.couponCode,
      discount: ctx.discount
    };

    const title = renderTemplate(rule.title, vars).slice(0, 80);
    const body = renderTemplate(rule.body, vars).slice(0, 300);

    try {
      await sendNotification(user._id, title, body, 'promo', null, {
        type: 'promo',
        nudgeKey: rule.key
      });
      sentCount += 1;
      if (user.fcmToken) pushSent += 1;
      await User.updateOne({ _id: user._id }, { $set: { [sentField]: new Date() } });
    } catch (err) {
      pushFailed += 1;
      console.error(`Promo nudge [${rule.key}] failed for ${user._id}:`, err.message);
    }
  }

  rule.lastRunAt = new Date();
  rule.lastSentCount = sentCount;
  await rule.save();

  await NotificationCampaign.create({
    title: rule.title,
    body: rule.body,
    audience: 'all',
    targetLabel: `Auto Nudge: ${rule.label}`,
    recipientCount: sentCount,
    pushSent,
    pushFailed,
    createdBy: adminId || null
  });

  return { rule, sentCount, pushSent, pushFailed };
};

let started = false;

const startPromoNudgeScheduler = () => {
  if (started) return;
  started = true;

  getOrSeedRules().catch((err) => console.error('Failed to seed promo rules:', err.message));

  cron.schedule('* * * * *', async () => {
    try {
      const now = new Date();
      const istTime = new Date(now.getTime() + 5.5 * 60 * 60000);
      const currentHHMM = `${String(istTime.getUTCHours()).padStart(2, '0')}:${String(
        istTime.getUTCMinutes()
      ).padStart(2, '0')}`;

      const dueRules = await PromoNotificationRule.find({
        isEnabled: true,
        scheduledTime: currentHHMM
      });

      for (const rule of dueRules) {
        if (rule.lastRunAt && now.getTime() - new Date(rule.lastRunAt).getTime() < 50 * 60 * 1000) {
          continue;
        }
        console.log(`🎯 Running scheduled promo nudge [${rule.key}] at ${currentHHMM} IST`);
        await executeRule(rule.key);
      }
    } catch (err) {
      console.error('Promo nudge scheduler sweep error:', err.message);
    }
  });

  console.log('🎯 Promo order-nudge scheduler started (checks every minute IST)');
};

module.exports = { getOrSeedRules, executeRule, startPromoNudgeScheduler };
