const mongoose = require('mongoose');

// Cache of pincode → area centre, so radius-based serviceability checks don't
// call the geocoder on every request. `found: false` remembers pincodes the
// geocoder couldn't place, so they aren't retried constantly.
const pincodeLocationSchema = new mongoose.Schema(
  {
    pincode: { type: String, required: true, unique: true, trim: true },
    found: { type: Boolean, default: true },
    lat: { type: Number },
    lng: { type: Number },
    city: { type: String },
    state: { type: String },
  },
  { timestamps: true }
);

module.exports = mongoose.models.PincodeLocation || mongoose.model('PincodeLocation', pincodeLocationSchema);
