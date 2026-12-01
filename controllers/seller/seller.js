const Seller = require('../../models/seller');
const Promotor = require('../../models/promotor');
const Shop = require('../../models/shop');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

exports.registerSeller = async (req, res) => {
  try {
    const {
      name,
      email,
      phone,
      password,
      businessName,
      gstNumber,
      panNumber,
      address,
      bankDetails,
      promotor
    } = req.body;

    const existingSeller = await Seller.findOne({
      $or: [{ email }, { phone }]
    });

    if (existingSeller) {
      return res.status(400).json({
        success: false,
        message: 'Seller with this email or phone already exists'
      });
    }

    const rawLat = address?.coordinates?.lat;
    const rawLng = address?.coordinates?.lng;
    const lat = Number(rawLat);
    const lng = Number(rawLng);
    if (rawLat == null || rawLng == null || !Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      return res.status(400).json({
        success: false,
        message: 'Valid shop latitude and longitude are required'
      });
    }

    let promotorData = null;
    if (promotor) {
      promotorData = await Promotor.findById(promotor);
      if (!promotorData) {
        return res.status(404).json({
          success: false,
          message: 'Promotor not found'
        });
      }
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const newSeller = new Seller({
      name,
      email,
      phone,
      password: hashedPassword,
      businessName,
      gstNumber,
      panNumber,
      address,
      bankDetails,
      promotor,
      approvalStatus: 'pending'
    });

    await newSeller.save();

    // ── Auto-create a Shop for this seller ─────────────────────────────────────
    try {
      const newShop = new Shop({
        seller: newSeller._id,
        shopName: businessName,
        contactEmail: email,
        contactPhone: phone,
        description: '',
        address: address || {},
        timings: {
          monday: { open: '09:00', close: '18:00', closed: false },
          tuesday: { open: '09:00', close: '18:00', closed: false },
          wednesday: { open: '09:00', close: '18:00', closed: false },
          thursday: { open: '09:00', close: '18:00', closed: false },
          friday: { open: '09:00', close: '18:00', closed: false },
          saturday: { open: '09:00', close: '18:00', closed: false },
          sunday: { open: '09:00', close: '18:00', closed: false },
          timezone: 'Asia/Kolkata'
        }
      });
      await newShop.save();
      // Store shop ref on seller
      newSeller.shop = newShop._id;
      await newSeller.save();
    } catch (shopError) {
      // Avoid leaving a seller without the shop required for product discovery.
      await Seller.findByIdAndDelete(newSeller._id);
      throw shopError;
    }

    res.status(201).json({
      success: true,
      message: 'Seller registered successfully. Awaiting admin approval.',
      data: {
        seller: {
          id: newSeller._id,
          name: newSeller.name,
          email: newSeller.email,
          businessName: newSeller.businessName,
          approvalStatus: newSeller.approvalStatus
        },
        promotor: promotorData ? {
          id: promotorData._id,
          name: promotorData.name,
          city: promotorData.address.city
        } : null
      }
    });

  } catch (error) {
    console.error('Seller registration error:', error);

    if (req.body.email) {
      await Seller.findOneAndDelete({ email: req.body.email });
    }

    res.status(500).json({
      success: false,
      message: 'Error registering seller',
      error: error.message
    });
  }
};

exports.updateProfile = async (req, res) => {
  try {
    const allowed = [
      'name',
      'email',
      'phone',
      'businessName',
      'gstNumber',
      'panNumber',
      'fssaiNumber',
      'address',
      'bankDetails',
    ];

    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, message: 'No valid fields provided' });
    }

    // If email or phone is being changed, check it isn't taken by another seller
    if (updates.email || updates.phone) {
      const conflict = await Seller.findOne({
        _id: { $ne: req.seller._id },
        $or: [
          ...(updates.email ? [{ email: updates.email }] : []),
          ...(updates.phone ? [{ phone: updates.phone }] : []),
        ],
      });
      if (conflict) {
        return res.status(400).json({
          success: false,
          message: 'Email or phone already in use by another seller',
        });
      }
    }

    const seller = await Seller.findByIdAndUpdate(
      req.seller._id,
      { $set: updates },
      { new: true, runValidators: true }
    ).select('-password');

    res.status(200).json({ success: true, message: 'Profile updated successfully', seller });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ success: false, message: 'Error updating profile', error: error.message });
  }
};

exports.getProfile = async (req, res) => {
  try {
    const seller = await Seller.findById(req.seller._id)
      .select('-password')
      .populate('promotor', 'name email phone address commissionRate commissionType')
      .populate('shop', 'shopName slug logo coverImage shopType isActive status');

    if (!seller) {
      return res.status(404).json({
        success: false,
        message: 'Seller not found'
      });
    }

    res.status(200).json({
      success: true,
      seller
    });
  } catch (error) {
    console.error('Get seller profile error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching profile',
      error: error.message
    });
  }
};

exports.loginSeller = async (req, res) => {
  try {
    const { email, password } = req.body;

    const seller = await Seller.findOne({ email });
    if (!seller) {
      return res.status(404).json({ message: 'Seller not found' });
    }

    const passwordMatches = await bcrypt.compare(password || '', seller.password);
    if (!passwordMatches) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    if (seller.approvalStatus !== 'approved') {
      return res.status(403).json({
        message: seller.approvalStatus === 'rejected'
          ? `Your account was rejected${seller.rejectionReason ? `: ${seller.rejectionReason}` : ''}`
          : 'Your account is pending admin approval',
        approvalStatus: seller.approvalStatus
      });
    }

    const token = jwt.sign(
      { id: seller._id, email: seller.email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.status(200).json({
      message: 'Login successful',
      token,
      seller: {
        id: seller._id,
        name: seller.name,
        email: seller.email,
        approvalStatus: seller.approvalStatus
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Error logging in', error: error.message });
  }
};
