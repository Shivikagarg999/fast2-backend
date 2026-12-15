const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const Seller = require('../../models/seller');
const Shop = require('../../models/shop');

/**
 * POST /api/erp/auth/login
 * Body: { email, password }
 * Login for erp.gmkart.com: sellers by default, GMKart admins with role: 'admin'.
 */
exports.login = async (req, res) => {
  try {
    const { email, password, role } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }
    const normalizedEmail = String(email).trim().toLowerCase();

    // GMKart admins can also sign in (central procurement, all shops)
    if (role === 'admin') {
      const Admin = require('../../models/admin');
      const admin = await Admin.findOne({ email: normalizedEmail }).select('+password').populate('role');
      if (!admin || !(await admin.matchPassword(password))) {
        return res.status(401).json({ success: false, message: 'Invalid admin email or password' });
      }
      if (!admin.isActive) {
        return res.status(403).json({ success: false, message: 'Admin account is deactivated' });
      }
      const token = jwt.sign({ id: admin._id }, process.env.JWT_SECRET, { expiresIn: '7d' });
      return res.json({
        success: true,
        token,
        user: {
          id: admin._id,
          role: 'admin',
          name: admin.name || admin.email,
          email: admin.email,
          adminRole: admin.role?.name || '',
          shopId: null,
          shopName: 'GMKart (Central)',
        },
      });
    }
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
