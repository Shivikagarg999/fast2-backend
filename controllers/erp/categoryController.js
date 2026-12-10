const mongoose = require('mongoose');
const Category = require('../../models/category');
const Subcategory = require('../../models/subcategory');
const Product = require('../../models/product');

exports.getCategories = async (req, res) => {
  try {
    const categories = await Category.find({}).sort({ sortOrder: 1, name: 1 }).lean();
    const counts = await Product.aggregate([
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]);
    const countMap = new Map(counts.map((c) => [String(c._id), c.count]));

    return res.json({
      success: true,
      categories: categories.map((c) => ({ ...c, productCount: countMap.get(String(c._id)) || 0 })),
    });
  } catch (err) {
    console.error('ERP getCategories error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load categories', error: err.message });
  }
};

exports.createCategory = async (req, res) => {
  try {
    const { name, image, hsnCode, gstPercent, taxType, defaultUOM, isActive, sortOrder } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, message: 'Category name is required' });
    }

    const category = await Category.create({
      name: String(name).trim(),
      image: image || '',
      hsnCode: hsnCode || '',
      gstPercent: Number(gstPercent) || 0,
      taxType: taxType || 'inclusive',
      defaultUOM: defaultUOM || 'piece',
      isActive: isActive !== undefined ? !!isActive : true,
      sortOrder: Number(sortOrder) || 0,
    });

    return res.status(201).json({ success: true, message: 'Category created', category });
  } catch (err) {
    console.error('ERP createCategory error:', err);
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: 'A category with this name already exists' });
    }
    return res.status(500).json({ success: false, message: 'Failed to create category', error: err.message });
  }
};

exports.updateCategory = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid category ID' });
    }

    const { name, image, hsnCode, gstPercent, taxType, defaultUOM, isActive, sortOrder } = req.body || {};
    const update = {};
    if (name !== undefined) update.name = String(name).trim();
    if (image !== undefined) update.image = image;
    if (hsnCode !== undefined) update.hsnCode = hsnCode;
    if (gstPercent !== undefined) update.gstPercent = Number(gstPercent) || 0;
    if (taxType !== undefined) update.taxType = taxType;
    if (defaultUOM !== undefined) update.defaultUOM = defaultUOM;
    if (isActive !== undefined) update.isActive = !!isActive;
    if (sortOrder !== undefined) update.sortOrder = Number(sortOrder) || 0;

    const category = await Category.findByIdAndUpdate(id, update, { new: true, runValidators: true });
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    return res.json({ success: true, message: 'Category updated', category });
  } catch (err) {
    console.error('ERP updateCategory error:', err);
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: 'A category with this name already exists' });
    }
    return res.status(500).json({ success: false, message: 'Failed to update category', error: err.message });
  }
};

exports.deleteCategory = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid category ID' });
    }

    const productCount = await Product.countDocuments({ category: id });
    if (productCount > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete: ${productCount} product(s) are assigned to this category`,
      });
    }

    await Subcategory.deleteMany({ category: id });
    const category = await Category.findByIdAndDelete(id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    return res.json({ success: true, message: 'Category deleted' });
  } catch (err) {
    console.error('ERP deleteCategory error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete category', error: err.message });
  }
};

exports.reorderCategories = async (req, res) => {
  try {
    const { order } = req.body || {};
    if (!Array.isArray(order) || order.length === 0) {
      return res.status(400).json({ success: false, message: 'order must be an array of category IDs' });
    }

    await Promise.all(
      order.map((id, index) =>
        mongoose.Types.ObjectId.isValid(id)
          ? Category.updateOne({ _id: id }, { $set: { sortOrder: index } })
          : Promise.resolve()
      )
    );

    return res.json({ success: true, message: 'Category order updated' });
  } catch (err) {
    console.error('ERP reorderCategories error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reorder categories', error: err.message });
  }
};

exports.getSubcategories = async (req, res) => {
  try {
    const { category } = req.query;
    const filter = {};
    if (category && mongoose.Types.ObjectId.isValid(category)) {
      filter.category = category;
    }

    const subcategories = await Subcategory.find(filter)
      .populate('category', 'name')
      .sort({ sortOrder: 1, name: 1 })
      .lean();

    const counts = await Product.aggregate([
      { $match: { subcategory: { $ne: null } } },
      { $group: { _id: '$subcategory', count: { $sum: 1 } } },
    ]);
    const countMap = new Map(counts.map((c) => [String(c._id), c.count]));

    return res.json({
      success: true,
      subcategories: subcategories.map((s) => ({ ...s, productCount: countMap.get(String(s._id)) || 0 })),
    });
  } catch (err) {
    console.error('ERP getSubcategories error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load subcategories', error: err.message });
  }
};

exports.createSubcategory = async (req, res) => {
  try {
    const { name, category, image, isActive, sortOrder } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, message: 'Subcategory name is required' });
    }
    if (!category || !mongoose.Types.ObjectId.isValid(category)) {
      return res.status(400).json({ success: false, message: 'A valid parent category is required' });
    }

    const parentExists = await Category.exists({ _id: category });
    if (!parentExists) {
      return res.status(404).json({ success: false, message: 'Parent category not found' });
    }

    const subcategory = await Subcategory.create({
      name: String(name).trim(),
      category,
      image: image || '',
      isActive: isActive !== undefined ? !!isActive : true,
      sortOrder: Number(sortOrder) || 0,
    });

    return res.status(201).json({ success: true, message: 'Subcategory created', subcategory });
  } catch (err) {
    console.error('ERP createSubcategory error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create subcategory', error: err.message });
  }
};

exports.updateSubcategory = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid subcategory ID' });
    }

    const { name, category, image, isActive, sortOrder } = req.body || {};
    const update = {};
    if (name !== undefined) update.name = String(name).trim();
    if (category !== undefined) {
      if (!mongoose.Types.ObjectId.isValid(category)) {
        return res.status(400).json({ success: false, message: 'Invalid parent category' });
      }
      update.category = category;
    }
    if (image !== undefined) update.image = image;
    if (isActive !== undefined) update.isActive = !!isActive;
    if (sortOrder !== undefined) update.sortOrder = Number(sortOrder) || 0;

    const subcategory = await Subcategory.findByIdAndUpdate(id, update, { new: true, runValidators: true });
    if (!subcategory) {
      return res.status(404).json({ success: false, message: 'Subcategory not found' });
    }

    return res.json({ success: true, message: 'Subcategory updated', subcategory });
  } catch (err) {
    console.error('ERP updateSubcategory error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update subcategory', error: err.message });
  }
};

exports.deleteSubcategory = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid subcategory ID' });
    }

    const productCount = await Product.countDocuments({ subcategory: id });
    if (productCount > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete: ${productCount} product(s) are assigned to this subcategory`,
      });
    }

    const subcategory = await Subcategory.findByIdAndDelete(id);
    if (!subcategory) {
      return res.status(404).json({ success: false, message: 'Subcategory not found' });
    }

    return res.json({ success: true, message: 'Subcategory deleted' });
  } catch (err) {
    console.error('ERP deleteSubcategory error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete subcategory', error: err.message });
  }
};
