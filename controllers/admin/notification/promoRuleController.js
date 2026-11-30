const PromoNotificationRule = require('../../../models/promoNotificationRule');
const { getOrSeedRules, executeRule } = require('../../../services/promoNudgeScheduler');

exports.getPromoRules = async (req, res) => {
  try {
    const rules = await getOrSeedRules();
    return res.status(200).json({ success: true, data: rules });
  } catch (error) {
    console.error('Get promo rules error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load promo notification rules' });
  }
};

exports.updatePromoRule = async (req, res) => {
  try {
    const { key } = req.params;
    const { isEnabled, title, body, scheduledTime, cooldownDays, minWalletAmount, couponCodeOverride } = req.body || {};

    await getOrSeedRules();
    const rule = await PromoNotificationRule.findOne({ key });
    if (!rule) {
      return res.status(404).json({ success: false, message: 'Promo rule not found' });
    }

    if (typeof isEnabled === 'boolean') rule.isEnabled = isEnabled;
    if (typeof title === 'string') {
      const clean = title.trim();
      if (!clean || clean.length > 80) {
        return res.status(400).json({ success: false, message: 'Title is required (max 80 chars)' });
      }
      rule.title = clean;
    }
    if (typeof body === 'string') {
      const clean = body.trim();
      if (!clean || clean.length > 300) {
        return res.status(400).json({ success: false, message: 'Message is required (max 300 chars)' });
      }
      rule.body = clean;
    }
    if (typeof scheduledTime === 'string' && /^\d{2}:\d{2}$/.test(scheduledTime.trim())) {
      rule.scheduledTime = scheduledTime.trim();
    }
    if (cooldownDays !== undefined && Number.isFinite(Number(cooldownDays))) {
      rule.cooldownDays = Math.max(0, Math.min(60, Number(cooldownDays)));
    }
    if (minWalletAmount !== undefined && Number.isFinite(Number(minWalletAmount))) {
      rule.minWalletAmount = Math.max(0, Number(minWalletAmount));
    }
    if (typeof couponCodeOverride === 'string') {
      rule.couponCodeOverride = couponCodeOverride.trim().toUpperCase();
    }

    await rule.save();
    return res.status(200).json({ success: true, message: 'Promo rule updated', data: rule });
  } catch (error) {
    console.error('Update promo rule error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update promo rule' });
  }
};

exports.runPromoRuleNow = async (req, res) => {
  try {
    const { key } = req.params;
    const ignoreCooldown = Boolean(req.body?.ignoreCooldown);
    const result = await executeRule(key, { ignoreCooldown, adminId: req.admin?._id });
    return res.status(200).json({
      success: true,
      message: `Sent to ${result.sentCount} customer(s) (${result.pushSent} push delivered)`,
      data: result
    });
  } catch (error) {
    console.error('Run promo rule error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to send promo nudge' });
  }
};
