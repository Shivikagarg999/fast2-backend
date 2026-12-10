const jwt = require('jsonwebtoken');
const Admin = require('../models/admin');
const Seller = require('../models/seller');
const Shop = require('../models/shop');

/**
 * Dual-role ERP authentication middleware.
 * Accepts either an Admin JWT or an approved Seller JWT.
 * Injects req.admin or req.seller, plus normalized req.erpUser.
 */
const erpAuth = async (req, res, next) => {
  try {
    const authHeader = req.header('Authorization') || req.headers.authorization;
    const token = authHeader && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : null;

    if (!token) {
      return res.status(401).json({ success: false, message: 'No token provided, access denied' });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const roleHint = (req.header('x-erp-role') || '').toLowerCase();

    if (roleHint !== 'seller') {
      const admin = await Admin.findById(decoded.id).populate('role');
      if (admin) {
        if (!admin.isActive) {
          return res.status(403).json({ success: false, message: 'Admin account is deactivated' });
        }
        req.admin = admin;
        req.erpUser = {
          role: 'admin',
          id: admin._id,
          name: admin.name || admin.email || 'Admin',
          email: admin.email,
          sellerId: null,
          shopId: null,
        };
        return next();
      }
    }

    const seller = await Seller.findById(decoded.id).populate('shop');
    if (seller) {
      if (seller.approvalStatus !== 'approved') {
        return res.status(403).json({ success: false, message: 'Your seller account is not approved yet' });
      }
      if (!seller.isActive) {
        return res.status(403).json({ success: false, message: 'Your seller account is inactive' });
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
      req.seller = seller;
      req.erpUser = {
        role: 'seller',
        id: seller._id,
        name: seller.name || seller.businessName || 'Seller',
        email: seller.email,
        businessName: seller.businessName,
        sellerId: seller._id,
        shopId,
        shopName,
      };
      return next();
    }

    return res.status(401).json({ success: false, message: 'Account not found for token' });
  } catch (err) {
    console.error('ERP Auth Error:', err.message);
    return res.status(401).json({ success: false, message: 'Invalid or expired token' });
  }
};

const requireErpAdmin = (req, res, next) => {
  if (!req.erpUser || req.erpUser.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Admin access required' });
  }
  next();
};

module.exports = { erpAuth, requireErpAdmin };
