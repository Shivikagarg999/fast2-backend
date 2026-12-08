#!/usr/bin/env node
/**
 * One-time admin op: extend the customer delivery service radius so fewer users
 * see "not available at your location".
 *
 *   node scripts/extendDeliveryRadius.js            # dry run (default +8 km)
 *   node scripts/extendDeliveryRadius.js --apply
 *   node scripts/extendDeliveryRadius.js --apply --km 5     # bump by 5 km
 *   node scripts/extendDeliveryRadius.js --apply --set 15   # set radius = 15 km
 *
 * Mechanics: productServiceRadiusKm is auto-synced to the last delivery slab's
 * toKm whenever slabs are saved, so to raise the radius we extend the last
 * slab's toKm. The last slab's rate/chargeType is left untouched, so delivery
 * charges for distances inside the old range don't change; distances in the
 * newly-added range pay the (previously final) last band's rate.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const AppConfig = require('../models/appConfig');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const kmIdx = args.indexOf('--km');
const setIdx = args.indexOf('--set');
const bumpKm = kmIdx >= 0 ? Number(args[kmIdx + 1]) : 8;
const setKm = setIdx >= 0 ? Number(args[setIdx + 1]) : null;

(async () => {
  await mongoose.connect(process.env.MONGO_URI);

  const cfg = await AppConfig.findOne({ app: 'customer' });
  if (!cfg) {
    console.error('❌ No customer AppConfig found. Create one from admin first.');
    process.exit(1);
  }

  const slabs = (cfg.deliverySlabs || []).slice().sort((a, b) => a.fromKm - b.fromKm);
  if (!slabs.length) {
    console.error('❌ No deliverySlabs configured. Set them in admin → App Version / Force Update.');
    process.exit(1);
  }

  const last = slabs[slabs.length - 1];
  const currentMax = last.toKm;
  const newMax = Number.isFinite(setKm) && setKm > 0 ? setKm : currentMax + bumpKm;

  console.log('— current productServiceRadiusKm :', cfg.productServiceRadiusKm);
  console.log('— current last-slab range        :', `${last.fromKm}-${last.toKm} km (${last.chargeType} ₹${last.rate})`);
  console.log('— new last-slab range            :', `${last.fromKm}-${newMax} km`);
  console.log('— new productServiceRadiusKm     :', newMax);

  if (newMax <= last.fromKm) {
    console.error('❌ New max must be greater than last slab fromKm.');
    process.exit(1);
  }

  if (!apply) {
    console.log('\nDry run — pass --apply to write.');
    process.exit(0);
  }

  last.toKm = newMax;
  cfg.deliverySlabs = slabs;
  cfg.productServiceRadiusKm = newMax;
  await cfg.save();

  console.log('\n✅ Updated.');
  process.exit(0);
})().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
