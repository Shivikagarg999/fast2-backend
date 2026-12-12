const PincodeLocation = require('../models/pincodeLocation');
const { resolvePincode } = require('./mapbox');

// Pincode -> area-centre coordinates (cached in Mongo + memory), used to
// measure how far a customer is from a shop when only the pincode is known.
const NOT_FOUND_RETRY_MS = 24 * 60 * 60 * 1000;

const normalizePincode = (value) => String(value ?? '').replace(/\s+/g, '');
const isPincode = (value) => /^\d{6}$/.test(value);

const distanceKm = (a, b) => {
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};

const memoryCache = new Map();

// { lat, lng } for a pincode, or null when it can't be located.
const getPincodeLocation = async (pincode) => {
  const pin = normalizePincode(pincode);
  if (!isPincode(pin)) return null;
  if (memoryCache.has(pin)) return memoryCache.get(pin);

  const cached = await PincodeLocation.findOne({ pincode: pin }).lean();
  if (cached?.found) {
    const loc = { lat: cached.lat, lng: cached.lng };
    memoryCache.set(pin, loc);
    return loc;
  }
  if (cached && Date.now() - new Date(cached.updatedAt).getTime() < NOT_FOUND_RETRY_MS) return null;

  const resolved = await resolvePincode(pin);
  // A null from the geocoder can be a network blip — remember it, but retry after a day.
  await PincodeLocation.updateOne(
    { pincode: pin },
    {
      $set: resolved
        ? { found: true, lat: resolved.lat, lng: resolved.lng, city: resolved.city, state: resolved.state }
        : { found: false },
    },
    { upsert: true }
  ).catch((err) => console.error('Pincode cache write failed:', err.message));

  const loc = resolved ? { lat: resolved.lat, lng: resolved.lng } : null;
  if (loc) memoryCache.set(pin, loc);
  return loc;
};

module.exports = {
  getPincodeLocation,
  distanceKm,
};
