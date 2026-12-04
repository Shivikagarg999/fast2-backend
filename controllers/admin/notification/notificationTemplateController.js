const NotificationTemplate = require('../../../models/notificationTemplate');
const {
  DEFAULT_MAP,
  getOrSeedTemplates,
  invalidateTemplateCache
} = require('../../../services/notificationTemplateService');
const { sweep: runCartAbandonmentSweep } = require('../../../services/cartAbandonmentScheduler');
const { sweep: runWinbackSweep } = require('../../../services/winbackScheduler');

exports.getNotificationTemplates = async (req, res) => {
  try {
    const templates = await getOrSeedTemplates();
    return res.status(200).json({ success: true, data: templates });
  } catch (error) {
    console.error('Get notification templates error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load notification templates' });
  }
};

exports.updateNotificationTemplate = async (req, res) => {
  try {
    const { key } = req.params;
    const {
      isEnabled,
      title,
      body,
      whatsappEnabled,
      whatsappTemplateName,
      whatsappLanguage,
      abandonAfterMinutes,
      sweepWindowMinutes,
      cooldownHours,
      inactiveAfterDays,
      cooldownDays
    } = req.body || {};

    await getOrSeedTemplates();
    const template = await NotificationTemplate.findOne({ key });
    if (!template) {
      return res.status(404).json({ success: false, message: 'Notification template not found' });
    }

    if (typeof isEnabled === 'boolean') template.isEnabled = isEnabled;
    if (typeof title === 'string') {
      const clean = title.trim();
      if (!clean || clean.length > 120) {
        return res.status(400).json({ success: false, message: 'Title is required (max 120 chars)' });
      }
      template.title = clean;
    }
    if (typeof body === 'string') {
      const clean = body.trim();
      if (!clean || clean.length > 500) {
        return res.status(400).json({ success: false, message: 'Message is required (max 500 chars)' });
      }
      template.body = clean;
    }

    if (typeof whatsappEnabled === 'boolean') template.whatsappEnabled = whatsappEnabled;
    if (typeof whatsappTemplateName === 'string') template.whatsappTemplateName = whatsappTemplateName.trim();
    if (typeof whatsappLanguage === 'string' && whatsappLanguage.trim()) {
      template.whatsappLanguage = whatsappLanguage.trim();
    }

    if (abandonAfterMinutes !== undefined && Number.isFinite(Number(abandonAfterMinutes))) {
      template.abandonAfterMinutes = Math.max(1, Math.min(10080, Number(abandonAfterMinutes)));
    }
    if (sweepWindowMinutes !== undefined && Number.isFinite(Number(sweepWindowMinutes))) {
      template.sweepWindowMinutes = Math.max(5, Math.min(10080, Number(sweepWindowMinutes)));
    }
    if (cooldownHours !== undefined && Number.isFinite(Number(cooldownHours))) {
      template.cooldownHours = Math.max(0, Math.min(720, Number(cooldownHours)));
    }
    if (inactiveAfterDays !== undefined && Number.isFinite(Number(inactiveAfterDays))) {
      template.inactiveAfterDays = Math.max(1, Math.min(365, Number(inactiveAfterDays)));
    }
    if (cooldownDays !== undefined && Number.isFinite(Number(cooldownDays))) {
      template.cooldownDays = Math.max(0, Math.min(365, Number(cooldownDays)));
    }

    await template.save();
    invalidateTemplateCache(key);

    return res.status(200).json({ success: true, message: 'Notification template updated', data: template });
  } catch (error) {
    console.error('Update notification template error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update notification template' });
  }
};

exports.resetNotificationTemplate = async (req, res) => {
  try {
    const { key } = req.params;
    const def = DEFAULT_MAP.get(key);
    if (!def) {
      return res.status(404).json({ success: false, message: 'Notification template not found' });
    }

    const updated = await NotificationTemplate.findOneAndUpdate(
      { key },
      { $set: def },
      { new: true, upsert: true }
    );
    invalidateTemplateCache(key);

    return res.status(200).json({ success: true, message: 'Reset to default', data: updated });
  } catch (error) {
    console.error('Reset notification template error:', error);
    return res.status(500).json({ success: false, message: 'Failed to reset notification template' });
  }
};

exports.runRetentionTemplateNow = async (req, res) => {
  try {
    const { key } = req.params;
    const ignoreCooldown = Boolean(req.body?.ignoreCooldown);

    if (key === 'cart_abandonment') {
      const result = await runCartAbandonmentSweep({ manual: true, ignoreCooldown });
      return res.status(200).json({
        success: true,
        message: `Cart abandonment reminder sent to ${result.sentCount} customer(s)`,
        data: result
      });
    }

    if (key === 'winback') {
      const result = await runWinbackSweep({ manual: true, ignoreCooldown });
      return res.status(200).json({
        success: true,
        message: `Win-back reminder sent to ${result.sentCount} customer(s)`,
        data: result
      });
    }

    return res.status(400).json({ success: false, message: 'Manual run is only supported for retention reminders' });
  } catch (error) {
    console.error('Run retention template error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to send reminders' });
  }
};
