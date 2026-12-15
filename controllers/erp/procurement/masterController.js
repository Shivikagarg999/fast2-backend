const { CompanyProfile, HsnSac, Uom, GstRate } = require('../../../models/procurement/masters');
const Shop = require('../../../models/shop');
const Seller = require('../../../models/seller');
const Product = require('../../../models/product');
const { ownerCtx, ownerScope, actor, isId, escapeRegex, sendError } = require('./context');

const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN_RE = /^[A-Z]{5}\d{4}[A-Z]$/;
const ADMIN_SCOPE = { ownerType: 'admin', seller: null };
const s = (v) => (v === undefined || v === null ? '' : String(v).trim());

// ─── Company Master ───────────────────────────────────────────────────────────

exports.getCompany = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    let company = await CompanyProfile.findOne(ownerScope(ctx)).lean();
    if (!company) {
      // Prefill from what GMKart already knows
      const draft = { ...ownerScope(ctx), legalName: ctx.ownerType === 'admin' ? 'GMKart' : '' };
      if (ctx.ownerType === 'seller') {
        const seller = await Seller.findById(ctx.seller).select('name businessName email phone gstNumber panNumber fssaiNumber address').lean();
        const shop = ctx.shopId ? await Shop.findById(ctx.shopId).select('shopName address contactPhone contactEmail').lean() : null;
        Object.assign(draft, {
          legalName: seller?.businessName || seller?.name || '',
          tradeName: shop?.shopName || '',
          gstin: (seller?.gstNumber || '').toUpperCase(),
          pan: (seller?.panNumber || '').toUpperCase(),
          fssai: seller?.fssaiNumber || '',
          email: shop?.contactEmail || seller?.email || '',
          phone: shop?.contactPhone || seller?.phone || '',
          address: {
            line: shop?.address?.street || '',
            city: shop?.address?.city || '',
            state: shop?.address?.state || '',
            pincode: shop?.address?.pincode || '',
          },
        });
      }
      company = { ...draft, _isNew: true };
    }
    return res.json({ success: true, company });
  } catch (err) {
    return sendError(res, err, 'load company');
  }
};

exports.saveCompany = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const b = req.body || {};
    const data = {
      legalName: s(b.legalName),
      tradeName: s(b.tradeName),
      gstin: s(b.gstin).toUpperCase(),
      pan: s(b.pan).toUpperCase(),
      cin: s(b.cin).toUpperCase(),
      tan: s(b.tan).toUpperCase(),
      fssai: s(b.fssai),
      msmeNumber: s(b.msmeNumber),
      address: { line: s(b.address?.line), city: s(b.address?.city), state: s(b.address?.state), pincode: s(b.address?.pincode) },
      phone: s(b.phone),
      email: s(b.email).toLowerCase(),
      website: s(b.website),
      logoUrl: s(b.logoUrl),
      bank: {
        bankName: s(b.bank?.bankName),
        accountNumber: s(b.bank?.accountNumber),
        accountName: s(b.bank?.accountName),
        ifsc: s(b.bank?.ifsc).toUpperCase(),
        branch: s(b.bank?.branch),
      },
      financialYearStartMonth: Math.min(12, Math.max(1, parseInt(b.financialYearStartMonth, 10) || 4)),
      poTerms: s(b.poTerms),
      updatedBy: actor(req),
    };
    if (!data.legalName) return res.status(400).json({ success: false, message: 'Legal name is required' });
    if (data.gstin && !GSTIN_RE.test(data.gstin)) return res.status(400).json({ success: false, message: 'GSTIN is not valid' });
    if (data.pan && !PAN_RE.test(data.pan)) return res.status(400).json({ success: false, message: 'PAN is not valid' });
    const company = await CompanyProfile.findOneAndUpdate(ownerScope(ctx), { $set: data, $setOnInsert: ownerScope(ctx) }, { new: true, upsert: true });
    return res.json({ success: true, message: 'Company details saved', company });
  } catch (err) {
    return sendError(res, err, 'save company');
  }
};

// ─── Branch / Site Master (GMKart shops & warehouses) ─────────────────────────

exports.listBranches = async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const shopFilter = ctx.ownerType === 'seller' ? { $or: [{ seller: ctx.seller }, ...(ctx.shopId ? [{ _id: ctx.shopId }] : [])] } : {};
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      Object.assign(shopFilter, { $and: [{ $or: [{ shopName: rx }, { 'address.city': rx }, { 'address.pincode': rx }] }] });
    }
    const shops = await Shop.find(shopFilter)
      .select('shopName address contactPhone contactEmail seller isActive status')
      .populate('seller', 'name businessName gstNumber')
      .sort({ shopName: 1 })
      .limit(500)
      .lean();
    const counts = await Product.aggregate([
      { $match: { shop: { $in: shops.map((x) => x._id) } } },
      { $group: { _id: '$shop', items: { $sum: 1 }, units: { $sum: { $ifNull: ['$quantity', 0] } } } },
    ]);
    const cmap = new Map(counts.map((c) => [String(c._id), c]));
    const branches = shops.map((sh) => ({
      _id: sh._id,
      type: 'shop',
      code: `SH-${String(sh._id).slice(-5).toUpperCase()}`,
      name: sh.shopName,
      owner: sh.seller?.businessName || sh.seller?.name || '',
      gstin: sh.seller?.gstNumber || '',
      address: [sh.address?.street, sh.address?.city, sh.address?.state, sh.address?.pincode].filter(Boolean).join(', '),
      city: sh.address?.city || '',
      state: sh.address?.state || '',
      phone: sh.contactPhone || '',
      active: sh.isActive !== false && sh.status !== 'inactive',
      items: cmap.get(String(sh._id))?.items || 0,
      units: cmap.get(String(sh._id))?.units || 0,
    }));
    let warehouses = [];
    if (ctx.ownerType === 'admin') {
      const Warehouse = require('../../../models/warehouse');
      warehouses = (await Warehouse.find({}).select('name code location contact warehouseManager isActive').lean()).map((w) => ({
        _id: w._id,
        type: 'warehouse',
        code: w.code || `WH-${String(w._id).slice(-5).toUpperCase()}`,
        name: w.name,
        owner: w.warehouseManager || '',
        address: [w.location?.address, w.location?.city, w.location?.state, w.location?.pincode].filter(Boolean).join(', '),
        city: w.location?.city || '',
        state: w.location?.state || '',
        phone: w.contact || '',
        active: w.isActive !== false,
      }));
    }
    return res.json({ success: true, branches: [...warehouses, ...branches] });
  } catch (err) {
    return sendError(res, err, 'load branches');
  }
};

// ─── HSN / SAC, UOM, GST masters ─────────────────────────────────────────────
// Admin entries are the common list everyone sees; sellers can add their own.

const DEFAULTS = {
  uom: [
    ['PCS', 'Pieces', 'PCS', 'count', 0], ['PKT', 'Packet', 'PAC', 'count', 0], ['BOX', 'Box', 'BOX', 'count', 0],
    ['DOZ', 'Dozen', 'DOZ', 'count', 0], ['BTL', 'Bottle', 'BTL', 'count', 0], ['BAG', 'Bag', 'BAG', 'count', 0],
    ['KG', 'Kilogram', 'KGS', 'weight', 3], ['G', 'Gram', 'GMS', 'weight', 0], ['QTL', 'Quintal', 'QTL', 'weight', 3],
    ['LTR', 'Litre', 'LTR', 'volume', 3], ['ML', 'Millilitre', 'MLT', 'volume', 0], ['MTR', 'Metre', 'MTR', 'length', 2],
    ['CBM', 'Cubic metre', 'CBM', 'volume', 3], ['NOS', 'Numbers', 'NOS', 'count', 0],
  ],
  gst: [
    ['Nil / Exempt', 0], ['GST 0.25%', 0.25], ['GST 3%', 3], ['GST 5%', 5], ['GST 12%', 12], ['GST 18%', 18], ['GST 28%', 28], ['GST 40%', 40],
  ],
  hsn: [
    ['HSN', '1001', 'Wheat and meslin', 0], ['HSN', '1006', 'Rice', 5], ['HSN', '1101', 'Wheat or meslin flour (atta)', 5],
    ['HSN', '0713', 'Dried leguminous vegetables (pulses, chana)', 5], ['HSN', '0401', 'Milk and cream', 0],
    ['HSN', '0402', 'Milk powder', 5], ['HSN', '0405', 'Butter and ghee', 12], ['HSN', '0701', 'Potatoes, fresh', 0],
    ['HSN', '0702', 'Tomatoes, fresh', 0], ['HSN', '0703', 'Onions, garlic, fresh', 0], ['HSN', '0803', 'Bananas, fresh', 0],
    ['HSN', '0902', 'Tea', 5], ['HSN', '0901', 'Coffee', 5], ['HSN', '1701', 'Sugar', 5], ['HSN', '1507', 'Soya-bean oil', 5],
    ['HSN', '1512', 'Sunflower / safflower oil', 5], ['HSN', '1905', 'Bread, biscuits, bakery', 18], ['HSN', '1902', 'Pasta, noodles', 12],
    ['HSN', '2106', 'Food preparations (namkeen etc.)', 12], ['HSN', '2201', 'Water, packaged drinking water', 18],
    ['HSN', '2202', 'Soft drinks, beverages', 40], ['HSN', '3305', 'Hair care preparations', 18], ['HSN', '3401', 'Soap', 18],
    ['HSN', '3402', 'Detergents', 18], ['HSN', '0910', 'Spices (ginger, turmeric etc.)', 5], ['HSN', '2501', 'Salt', 0],
    ['SAC', '996511', 'Road transport of goods (freight)', 5], ['SAC', '996791', 'Goods transport agency services', 18],
    ['SAC', '998599', 'Other support services (loading / unloading)', 18], ['SAC', '997212', 'Renting of commercial property', 18],
  ],
};

async function seedIfEmpty(kind) {
  if (kind === 'uom' && !(await Uom.exists(ADMIN_SCOPE))) {
    await Uom.insertMany(DEFAULTS.uom.map(([code, name, uqc, category, decimals]) => ({ ...ADMIN_SCOPE, code, name, uqc, category, decimals })), { ordered: false }).catch(() => {});
  }
  if (kind === 'gst' && !(await GstRate.exists(ADMIN_SCOPE))) {
    await GstRate.insertMany(DEFAULTS.gst.map(([name, rate]) => ({ ...ADMIN_SCOPE, name, rate })), { ordered: false }).catch(() => {});
  }
  if (kind === 'hsn' && !(await HsnSac.exists(ADMIN_SCOPE))) {
    await HsnSac.insertMany(DEFAULTS.hsn.map(([k, code, description, gstPercent]) => ({ ...ADMIN_SCOPE, kind: k, code, description, gstPercent })), { ordered: false }).catch(() => {});
  }
}

const MASTERS = {
  hsn: {
    Model: HsnSac,
    sort: { kind: 1, code: 1 },
    search: ['code', 'description'],
    pick: (b) => ({
      kind: b.kind === 'SAC' ? 'SAC' : 'HSN',
      code: s(b.code).replace(/\s+/g, ''),
      description: s(b.description),
      gstPercent: Math.max(0, Number(b.gstPercent) || 0),
      cessPercent: Math.max(0, Number(b.cessPercent) || 0),
      isActive: b.isActive !== false,
    }),
    validate: (d) => (!/^\d{4,8}$/.test(d.code) ? 'HSN/SAC code must be 4 to 8 digits' : null),
  },
  uom: {
    Model: Uom,
    sort: { code: 1 },
    search: ['code', 'name', 'uqc'],
    pick: (b) => ({
      code: s(b.code).toUpperCase(),
      name: s(b.name),
      uqc: s(b.uqc).toUpperCase(),
      category: b.category || 'count',
      decimals: Math.min(3, Math.max(0, parseInt(b.decimals, 10) || 0)),
      isActive: b.isActive !== false,
    }),
    validate: (d) => (!d.code || !d.name ? 'Code and name are required' : null),
  },
  gst: {
    Model: GstRate,
    sort: { rate: 1 },
    search: ['name', 'description'],
    pick: (b) => ({
      name: s(b.name) || `GST ${Number(b.rate) || 0}%`,
      rate: Math.max(0, Number(b.rate) || 0),
      cessPercent: Math.max(0, Number(b.cessPercent) || 0),
      description: s(b.description),
      isActive: b.isActive !== false,
    }),
    validate: (d) => (d.rate > 100 ? 'Rate is too high' : null),
  },
};

const visibleScope = (ctx) => (ctx.ownerType === 'admin' ? ADMIN_SCOPE : { $or: [ADMIN_SCOPE, ownerScope(ctx)] });

exports.listMaster = (kind) => async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const m = MASTERS[kind];
    await seedIfEmpty(kind);
    const and = [visibleScope(ctx)];
    if (req.query.active === '1') and.push({ isActive: true });
    if (kind === 'hsn' && req.query.kind) and.push({ kind: req.query.kind });
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      and.push({ $or: m.search.map((f) => ({ [f]: rx })) });
    }
    const rows = await m.Model.find({ $and: and }).sort(m.sort).limit(2000).lean();
    return res.json({
      success: true,
      rows: rows.map((r) => ({ ...r, shared: r.ownerType === 'admin', canEdit: r.ownerType === ctx.ownerType && String(r.seller || '') === String(ctx.seller || '') })),
    });
  } catch (err) {
    return sendError(res, err, `load ${kind} master`);
  }
};

exports.saveMaster = (kind) => async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const m = MASTERS[kind];
    const data = m.pick(req.body || {});
    const problem = m.validate(data);
    if (problem) return res.status(400).json({ success: false, message: problem });
    let doc;
    if (req.params.id) {
      if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid ID' });
      doc = await m.Model.findOneAndUpdate({ _id: req.params.id, ...ownerScope(ctx) }, { $set: data }, { new: true, runValidators: true });
      if (!doc) return res.status(404).json({ success: false, message: 'Not found, or it is a shared GMKart entry you can’t edit' });
    } else {
      doc = await m.Model.create({ ...data, ...ownerScope(ctx) });
    }
    return res.json({ success: true, message: 'Saved', row: doc });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ success: false, message: 'This code / rate already exists' });
    return sendError(res, err, `save ${kind}`);
  }
};

exports.deleteMaster = (kind) => async (req, res) => {
  try {
    const ctx = ownerCtx(req);
    const m = MASTERS[kind];
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid ID' });
    const doc = await m.Model.findOne({ _id: req.params.id, ...ownerScope(ctx) });
    if (!doc) return res.status(404).json({ success: false, message: 'Not found, or it is a shared GMKart entry you can’t delete' });
    // Don't delete codes that products still use — deactivate instead
    if (kind === 'hsn' && (await Product.exists({ $or: [{ hsnCode: doc.code }, { sacCode: doc.code }] }))) {
      doc.isActive = false;
      await doc.save();
      return res.json({ success: true, message: `${doc.code} is used by products — marked inactive instead` });
    }
    if (kind === 'uom' && (await Product.exists({ unit: new RegExp(`^${escapeRegex(doc.code)}$`, 'i') }))) {
      doc.isActive = false;
      await doc.save();
      return res.json({ success: true, message: `${doc.code} is used by products — marked inactive instead` });
    }
    await doc.deleteOne();
    return res.json({ success: true, message: 'Deleted' });
  } catch (err) {
    return sendError(res, err, `delete ${kind}`);
  }
};
