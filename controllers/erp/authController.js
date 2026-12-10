const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const Seller = require('../../models/seller');
const Shop = require('../../models/shop');

/**
 * POST /api/erp/auth/login
 * Body: { email, password }
 * Seller-only login for erp.gmkart.com (Admins access ERP directly from the Admin Panel).
 */
exports.login = async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const seller = await Seller.findOne({ email: normalizedEmail }).populate('shop');
    if (!seller) {
      return res.status(401).json({ success: false, message: 'Invalid seller email or password' });
    }

    if (seller.approvalStatus !== 'approved') {
      return res.status(403).json({
        success: false,
        message: seller.approvalStatus === 'rejected'
          ? `Your account was rejected${seller.rejectionReason ? `: ${seller.rejectionReason}` : ''}`
          : 'Your seller account is pending admin approval',
      });
    }

    if (!seller.isActive) {
      return res.status(403).json({ success: false, message: 'Your seller account is inactive' });
    }

    const isMatch = await bcrypt.compare(password, seller.password);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid seller email or password' });
    }

    let shopId = seller.shop?._id || seller.shop || null;
    let shopName = seller.shop?.shopName || seller.businessName || '';
    if (!shopId) {
      const shopDoc = await Shop.findOne({ seller: seller._id }).select('_id shopName');
      if (shopDoc) {
        shopId = shopDoc._id;
        shopName = shopDoc.shopName;
      }
    }

    const token = jwt.sign({ id: seller._id, email: seller.email }, process.env.JWT_SECRET, { expiresIn: '7d' });
    return res.json({
      success: true,
      token,
      user: {
        id: seller._id,
        role: 'seller',
        name: seller.name || seller.businessName,
        email: seller.email,
        businessName: seller.businessName,
        shopId,
        shopName,
      },
    });
  } catch (err) {
    console.error('ERP Login Error:', err);
    return res.status(500).json({ success: false, message: 'Login failed', error: err.message });
  }
};

/**
 * GET /api/erp/auth/me
 */
exports.getMe = async (req, res) => {
  return res.json({
    success: true,
    user: req.erpUser,
  });
};
