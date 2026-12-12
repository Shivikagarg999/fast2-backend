const Shop = require('../models/shop');
const AppConfig = require('../models/appConfig');
const { getPincodeLocation, distanceKm } = require('./pincodeRadius');

// Delivery is decided only by how far the product's shop is from the customer.
// The range is the farthest delivery slab (the same number pricing enforces),
// falling back to the product-listing radius, then 10 km.
const DEFAULT_RADIUS_KM = 10;

const getDeliveryRadiusKm = async () => {
  const config = await AppConfig.findOne({ app: 'customer' }).select('deliverySlabs productServiceRadiusKm').lean();
  const slabMax = Math.max(0, ...(config?.deliverySlabs || []).map((s) => Number(s.toKm) || 0));
  return slabMax || Number(config?.productServiceRadiusKm) || DEFAULT_RADIUS_KM;
};

const validCoords = (lat, lng) => {
  const la = Number(lat);
  const ln = Number(lng);
  return Number.isFinite(la) && Number.isFinite(ln) && la !== 0 && ln !== 0 && Math.abs(la) <= 90 && Math.abs(ln) <= 180
    ? { lat: la, lng: ln }
    : null;
};

// Exact coordinates when the client sent them, else the pincode's area centre.
const resolveCustomerLocation = async ({ lat, lng, pincode }) =>
  validCoords(lat, lng) || (pincode ? getPincodeLocation(pincode) : null);

const shopCoords = (shop) => validCoords(shop?.address?.coordinates?.lat, shop?.address?.coordinates?.lng);

// Returns the products that can't be delivered to `location`, each with a reason:
//   too_far  — the shop is outside the delivery radius
//   no_shop  — the product isn't linked to any shop with a known location
// `products` may have `shop` populated or as an id; the seller's shop is used
// when the product has no shop of its own.
const findUndeliverableProducts = async (products, location) => {
  if (!location) return [];
  const radiusKm = await getDeliveryRadiusKm();

  const idOf = (v) => (v?._id || v)?.toString();
  const shopIds = [...new Set(products.map((p) => idOf(p.shop)).filter(Boolean))];
  const sellerIds = [...new Set(products.filter((p) => !p.shop).map((p) => idOf(p.seller)).filter(Boolean))];
  const shops = await Shop.find({ $or: [{ _id: { $in: shopIds } }, { seller: { $in: sellerIds } }] })
    .select('shopName seller address.coordinates')
    .lean();
  const byId = new Map(shops.map((s) => [s._id.toString(), s]));
  const bySeller = new Map(shops.map((s) => [s.seller?.toString(), s]));

  const result = [];
  for (const product of products) {
    const shop = (product.shop && byId.get(idOf(product.shop))) || bySeller.get(idOf(product.seller));
    const coords = shopCoords(shop);
    if (!coords) {
      result.push({ product, reason: 'no_shop', shopName: shop?.shopName || null });
      continue;
    }
    const km = distanceKm(location, coords);
    if (km > radiusKm) {
      result.push({ product, reason: 'too_far', shopName: shop.shopName, distanceKm: Math.round(km * 10) / 10, radiusKm });
    }
  }
  return result;
};

module.exports = { getDeliveryRadiusKm, resolveCustomerLocation, findUndeliverableProducts };
