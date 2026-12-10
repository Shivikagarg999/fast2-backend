const ErpSettings = require('../../models/erpSettings');

function getScopeKey(erpUser) {
  return erpUser.role === 'seller' ? `seller:${erpUser.sellerId}` : 'global';
}

exports.getSettings = async (req, res) => {
  try {
    const scopeKey = getScopeKey(req.erpUser);
    let settings = await ErpSettings.findOne({ scopeKey }).lean();
    if (!settings && req.erpUser.role === 'seller') {
      settings = await ErpSettings.findOne({ scopeKey: 'global' }).lean();
    }
    return res.json({
      success: true,
      settings: settings || {
        scopeKey,
        slaThresholds: {
          pendingMinutes: 15,
          confirmedMinutes: 30,
          processingMinutes: 120,
          driverAssignMinutes: 20,
        },
        alerts: {
          lowStockDigestEnabled: true,
          slaPushEnabled: true,
          defaultLowStockThreshold: 10,
          digestEmail: req.erpUser.email || '',
        },
      },
    });
  } catch (err) {
    console.error('ERP getSettings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load settings' });
  }
};

exports.updateSettings = async (req, res) => {
  try {
    const scopeKey = getScopeKey(req.erpUser);
    const { slaThresholds, alerts } = req.body || {};

    const update = {
      scopeKey,
      ownerRole: req.erpUser.role === 'seller' ? 'seller' : 'global',
      seller: req.erpUser.role === 'seller' ? req.erpUser.sellerId : null,
    };
    if (slaThresholds) update.slaThresholds = slaThresholds;
    if (alerts) update.alerts = alerts;

    const settings = await ErpSettings.findOneAndUpdate(
      { scopeKey },
      { $set: update },
      { upsert: true, new: true }
    ).lean();

    return res.json({ success: true, message: 'Settings saved', settings });
  } catch (err) {
    console.error('ERP updateSettings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to save settings' });
  }
};
