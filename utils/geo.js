const getDistanceKm = (lat1, lng1, lat2, lng2) => {
  const earthRadiusKm = 6371;
  const toRadians = (degree) => degree * Math.PI / 180;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2))
    * Math.sin(dLng / 2) ** 2;
  return earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

// Charge is cumulative/tiered across the (contiguous) bands, like tax brackets:
// every band the distance reaches into contributes, and bands are summed.
//   - per_km band: rate × (the km of the distance that fall inside this band)
//   - flat band:   the flat rate, added once the distance reaches into the band
// e.g. slabs [0-3 flat ₹20] + [3-6 per_km ₹10] for a 5 km trip =
//   ₹20 + ₹10 × (5-3) = ₹40 (the earlier bands are NOT ignored).
// slabs need not be pre-sorted; they are assumed contiguous (enforced on save).
const sumTieredSlabCharge = (distanceKm, sortedBands) => {
  let charge = 0;
  for (const band of sortedBands) {
    if (distanceKm <= band.fromKm) break; // distance doesn't reach this band
    if (band.chargeType === 'flat') {
      charge += band.rate;
    } else {
      const kmInBand = Math.min(distanceKm, band.toKm) - band.fromKm;
      charge += band.rate * kmInBand;
    }
  }
  return Math.round(charge * 100) / 100;
};

const calculateSlabDeliveryCharge = (distanceKm, slabs) => {
  if (!slabs || !slabs.length) return null;

  const sorted = [...slabs].sort((a, b) => a.fromKm - b.fromKm);
  const maxKm = sorted[sorted.length - 1].toKm;

  if (distanceKm > maxKm) {
    return { withinRange: false, maxKm };
  }

  return { withinRange: true, charge: sumTieredSlabCharge(distanceKm, sorted), maxKm };
};

module.exports = { getDistanceKm, calculateSlabDeliveryCharge, sumTieredSlabCharge };
