const AppConfig = require('../../models/appConfig');
const imagekit = require('../../utils/imagekit');

// @desc    Get force-update config for an app (public — checked on every app launch)
// @route   GET /api/app-config?app=customer
// @access  Public
exports.getAppConfig = async (req, res) => {
  try {
    const app = req.query.app || 'customer';
    const config = await AppConfig.findOne({ app });

    if (!config) {
      // No config yet — don't block anyone until one is explicitly created.
      return res.status(200).json({
        success: true,
        minVersionCode: 1,
        latestVersionCode: 1,
        playStoreUrl: '',
        updateMessage: '',
        productServiceRadiusKm: 5,
        freeDeliveryThreshold: 199,
        deliverySlabs: [],
        driverPayoutSlabs: [],
        headerGradientStart: '',
        headerGradientEnd: '',
        homeAnimationUrl: '',
        whatsappWelcomeMessage: ''
      });
    }

    res.status(200).json({
      success: true,
      minVersionCode: config.minVersionCode,
      latestVersionCode: config.latestVersionCode,
      playStoreUrl: config.playStoreUrl,
      updateMessage: config.updateMessage,
      productServiceRadiusKm: config.productServiceRadiusKm || 5,
      freeDeliveryThreshold: config.freeDeliveryThreshold ?? 199,
      deliverySlabs: config.deliverySlabs || [],
      driverPayoutSlabs: config.driverPayoutSlabs || [],
      homeAnimationUrl: config.homeAnimationUrl || '',
      headerGradientStart: config.headerGradientStart || '',
      headerGradientEnd: config.headerGradientEnd || '',
      whatsappWelcomeMessage: config.whatsappWelcomeMessage || ''
    });
  } catch (error) {
    console.error('Get app config error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch app config' });
  }
};

// Shared by deliverySlabs (customer delivery charge) and driverPayoutSlabs
// (driver payout) — both are the same fromKm/toKm/chargeType/rate shape.
// Returns the normalized, sorted array, or throws with a user-facing message.
const normalizeSlabs = (slabs, fieldName) => {
  if (!Array.isArray(slabs) || !slabs.length) {
    throw new Error(`${fieldName} must be a non-empty array`);
  }

  const normalized = slabs
    .map((slab) => ({
      fromKm: Number(slab.fromKm),
      toKm: Number(slab.toKm),
      chargeType: slab.chargeType,
      rate: Number(slab.rate)
    }))
    .sort((a, b) => a.fromKm - b.fromKm);

  for (let i = 0; i < normalized.length; i++) {
    const slab = normalized[i];
    if (!Number.isFinite(slab.fromKm) || !Number.isFinite(slab.toKm) || slab.toKm <= slab.fromKm) {
      throw new Error('Each slab must have toKm greater than fromKm');
    }
    if (!['flat', 'per_km'].includes(slab.chargeType)) {
      throw new Error("Each slab's chargeType must be 'flat' or 'per_km'");
    }
    if (!Number.isFinite(slab.rate) || slab.rate < 0) {
      throw new Error('Each slab rate must be 0 or greater');
    }
    if (i === 0 && slab.fromKm !== 0) {
      throw new Error('The first slab must start at 0 km');
    }
    if (i > 0 && slab.fromKm !== normalized[i - 1].toKm) {
      throw new Error('Slabs must be contiguous with no gaps or overlaps');
    }
  }

  return normalized;
};

// @desc    Create or update the force-update config for an app
// @route   PUT /api/admin/app-config
// @access  Private (admin)
exports.upsertAppConfig = async (req, res) => {
  try {
    const { app, minVersionCode, latestVersionCode, playStoreUrl, updateMessage, productServiceRadiusKm, freeDeliveryThreshold, deliverySlabs, driverPayoutSlabs, headerGradientStart, headerGradientEnd, whatsappWelcomeMessage } = req.body;

    if (!app || !['customer', 'driver'].includes(app)) {
      return res.status(400).json({ success: false, error: "app must be 'customer' or 'driver'" });
    }

    const hexColorPattern = /^#[0-9A-Fa-f]{6}$/;
    if (headerGradientStart !== undefined && headerGradientStart !== '' && !hexColorPattern.test(headerGradientStart)) {
      return res.status(400).json({ success: false, error: 'headerGradientStart must be a hex color like #F0FAFF' });
    }
    if (headerGradientEnd !== undefined && headerGradientEnd !== '' && !hexColorPattern.test(headerGradientEnd)) {
      return res.status(400).json({ success: false, error: 'headerGradientEnd must be a hex color like #D6F0FB' });
    }
    if (productServiceRadiusKm !== undefined &&
        (!Number.isFinite(Number(productServiceRadiusKm)) || Number(productServiceRadiusKm) < 0.1 || Number(productServiceRadiusKm) > 100)) {
      return res.status(400).json({ success: false, error: 'productServiceRadiusKm must be between 0.1 and 100' });
    }
    if (freeDeliveryThreshold !== undefined &&
        (!Number.isFinite(Number(freeDeliveryThreshold)) || Number(freeDeliveryThreshold) < 0)) {
      return res.status(400).json({ success: false, error: 'freeDeliveryThreshold must be 0 or greater' });
    }

    let normalizedSlabs;
    let normalizedPayoutSlabs;
    try {
      if (deliverySlabs !== undefined) normalizedSlabs = normalizeSlabs(deliverySlabs, 'deliverySlabs');
      if (driverPayoutSlabs !== undefined) normalizedPayoutSlabs = normalizeSlabs(driverPayoutSlabs, 'driverPayoutSlabs');
    } catch (validationError) {
      return res.status(400).json({ success: false, error: validationError.message });
    }

    const config = await AppConfig.findOneAndUpdate(
      { app },
      {
        app,
        ...(minVersionCode !== undefined && { minVersionCode }),
        ...(latestVersionCode !== undefined && { latestVersionCode }),
        ...(playStoreUrl !== undefined && { playStoreUrl }),
        ...(updateMessage !== undefined && { updateMessage }),
        ...(productServiceRadiusKm !== undefined && { productServiceRadiusKm: Number(productServiceRadiusKm) }),
        ...(freeDeliveryThreshold !== undefined && { freeDeliveryThreshold: Number(freeDeliveryThreshold) }),
        ...(normalizedSlabs !== undefined && {
          deliverySlabs: normalizedSlabs,
          productServiceRadiusKm: normalizedSlabs[normalizedSlabs.length - 1].toKm
        }),
        ...(normalizedPayoutSlabs !== undefined && { driverPayoutSlabs: normalizedPayoutSlabs }),
        ...(headerGradientStart !== undefined && { headerGradientStart }),
        ...(headerGradientEnd !== undefined && { headerGradientEnd }),
        ...(whatsappWelcomeMessage !== undefined && { whatsappWelcomeMessage })
      },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    res.status(200).json({ success: true, config });
  } catch (error) {
    console.error('Upsert app config error:', error);
    res.status(500).json({ success: false, error: 'Failed to update app config' });
  }
};

exports.uploadHomeAnimation = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Animation file (GIF/WebP/MP4) is required' });
    }
    const uploaded = await imagekit.upload({
      file: req.file.buffer,
      fileName: `home_animation_${Date.now()}_${req.file.originalname}`,
      folder: '/app-home-animation'
    });
    const config = await AppConfig.findOneAndUpdate(
      { app: 'customer' },
      { app: 'customer', homeAnimationUrl: uploaded.url },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );
    return res.status(200).json({ success: true, url: config.homeAnimationUrl });
  } catch (error) {
    console.error('Upload home animation error:', error);
    return res.status(500).json({ success: false, message: 'Failed to upload animation' });
  }
};

exports.removeHomeAnimation = async (req, res) => {
  try {
    await AppConfig.findOneAndUpdate({ app: 'customer' }, { $set: { homeAnimationUrl: '' } }, { upsert: true });
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error('Remove home animation error:', error);
    return res.status(500).json({ success: false, message: 'Failed to remove animation' });
  }
};
