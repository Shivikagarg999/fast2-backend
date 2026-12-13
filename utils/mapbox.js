const axios = require("axios");

// Same public Mapbox token both Flutter apps already ship with.
const MAPBOX_TOKEN = process.env.MAPBOX_ACCESS_TOKEN;
const GEOCODE_BASE = "https://api.mapbox.com/geocoding/v5/mapbox.places";

// Resolves a 6-digit Indian pincode to its area's centre {lat, lng} along
// with city/state context when available. Used instead of geocoding the full
// free-text address — place names like "Chandpur" exist in multiple states,
// and a wrong match there can send a whole order to the wrong city's
// coordinates. The pincode itself is already validated (6 digits) and far
// less ambiguous. Returns null on any failure (no match, network error,
// missing token) so callers can fall back gracefully.
const resolvePincode = async (pincode) => {
  if (!MAPBOX_TOKEN || !pincode) return null;
  try {
    const { data } = await axios.get(
      `${GEOCODE_BASE}/${encodeURIComponent(pincode)}.json`,
      { params: { access_token: MAPBOX_TOKEN, country: "IN", limit: 1, types: "postcode" } }
    );
    const feature = data?.features?.[0];
    const center = feature?.center;
    if (!Array.isArray(center) || center.length < 2) return null;
    const context = Array.isArray(feature?.context) ? feature.context : [];
    const city =
      context.find((c) => c.id?.startsWith("place."))?.text ||
      context.find((c) => c.id?.startsWith("district."))?.text ||
      context.find((c) => c.id?.startsWith("locality."))?.text ||
      null;
    const state = context.find((c) => c.id?.startsWith("region."))?.text || null;
    return { lat: center[1], lng: center[0], city, state };
  } catch (error) {
    console.error("Mapbox pincode geocoding error:", error.response?.data || error.message);
    return null;
  }
};

// Words too common in Indian addresses to prove a match ("Gwalior, Gird, 474002"
// is Mapbox giving up and returning the city, not finding the locality).
const GENERIC_WORDS = new Set([
  "road", "rd", "marg", "street", "st", "lane", "gali", "nagar", "colony", "sector", "block", "ward",
  "near", "opp", "opposite", "behind", "main", "new", "old", "the", "and", "india", "gird", "city",
  "house", "flat", "floor", "no", "number", "madhya", "pradesh", "mp", "district"
]);
const words = (text) =>
  String(text || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);

const toRad = (x) => (x * Math.PI) / 180;
const kmBetween = (a, b) => {
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};

// Locates a typed street address, but only returns a result we can trust:
//   - a street / landmark / locality, not just the city or pincode;
//   - whose name actually appears in what the customer wrote (Mapbox often
//     answers an unknown locality with the city centre or a same-named place
//     elsewhere);
//   - within maxKm of the pincode centre the customer gave.
// Returns { lat, lng, matched } or null (caller then asks for a 📍 location).
const geocodeAddress = async ({ addressLine, city, pincode, near, maxKm = 5 }) => {
  if (!MAPBOX_TOKEN || !addressLine || !near) return null;
  const query = [addressLine, city, pincode].filter(Boolean).join(", ");
  const d = 0.09; // ~10 km box around the pincode centre
  try {
    const { data } = await axios.get(`${GEOCODE_BASE}/${encodeURIComponent(query)}.json`, {
      params: {
        access_token: MAPBOX_TOKEN,
        country: "IN",
        limit: 5,
        proximity: `${near.lng},${near.lat}`,
        bbox: [near.lng - d, near.lat - d, near.lng + d, near.lat + d].join(","),
        types: "address,poi,neighborhood,locality"
      }
    });
    const typed = new Set(words(addressLine));
    const cityWords = new Set(words(city));
    for (const feature of data?.features || []) {
      const [lng, lat] = feature.center || [];
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      const nameWords = words(feature.text).filter(
        (w) => w.length >= 3 && !GENERIC_WORDS.has(w) && !cityWords.has(w) && !/^\d+$/.test(w)
      );
      if (!nameWords.length || !nameWords.every((w) => typed.has(w))) continue;
      if (kmBetween(near, { lat, lng }) > maxKm) continue;
      return { lat, lng, matched: feature.place_name };
    }
    return null;
  } catch (error) {
    console.error("Mapbox address geocoding error:", error.response?.data || error.message);
    return null;
  }
};

module.exports = { resolvePincode, geocodeAddress };
