require('dotenv').config();

const mongoose = require('mongoose');
const Razorpay = require('razorpay');
const WhatsappOrder = require('../models/whatsappOrder');
const { handleWhatsappPaymentLinkPaid } = require('../controllers/whatsapp/whatsappController');

// Diagnoses + recovers WhatsApp online orders where the customer paid but the
// real Order was never created (e.g. the payment_link.paid webhook never fired
// because it isn't subscribed in the Razorpay dashboard). For every stuck
// WhatsApp order it asks Razorpay the true payment-link status; if Razorpay says
// "paid", it runs the exact same handler the webhook would have, creating the
// Order and sending the WhatsApp confirmation.
//
// Dry run (no changes):   node scripts/reconcileWhatsappOrders.js
// Apply the fix:          node scripts/reconcileWhatsappOrders.js --apply

const APPLY = process.argv.includes('--apply');

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

const run = async () => {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required (run on the server)');
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    throw new Error('RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are required');
  }

  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Connected. Mode: ${APPLY ? 'APPLY (will create orders)' : 'DRY RUN (read-only)'}\n`);

  // Stuck = a payment link was created, but it never became a real Order.
  const stuck = await WhatsappOrder.find({
    razorpayPaymentLinkId: { $ne: null },
    order: null,
    status: { $nin: ['cod_confirmed', 'cancelled', 'undeliverable', 'expired'] },
  })
    .sort({ createdAt: -1 })
    .limit(100);

  console.log(`Found ${stuck.length} WhatsApp order(s) with a payment link but no Order.\n`);

  let paidButStuck = 0;
  let reconciled = 0;

  for (const wo of stuck) {
    let link;
    try {
      link = await razorpay.paymentLink.fetch(wo.razorpayPaymentLinkId);
    } catch (e) {
      console.log(`- ${wo._id} (${wo.whatsappPhone}) status=${wo.status} | Razorpay fetch failed: ${e.message}`);
      continue;
    }

    console.log(`- ${wo._id} (${wo.whatsappPhone}) dbStatus=${wo.status} | razorpayLinkStatus=${link.status} | ₹${wo.finalAmount}`);

    if (link.status !== 'paid') continue;
    paidButStuck++;

    if (!APPLY) {
      console.log('    → PAID on Razorpay but no Order. Re-run with --apply to create it.');
      continue;
    }

    // Fetch the actual payment so the Order records razorpayPaymentId.
    let paymentEntity = {};
    const paymentId = link.payments?.find((p) => p.status === 'captured')?.payment_id || link.payments?.[0]?.payment_id;
    if (paymentId) {
      try {
        paymentEntity = await razorpay.payments.fetch(paymentId);
      } catch (e) {
        console.log(`    (could not fetch payment ${paymentId}: ${e.message})`);
      }
    }

    try {
      await handleWhatsappPaymentLinkPaid(link, paymentEntity);
      const refreshed = await WhatsappOrder.findById(wo._id).select('order status');
      if (refreshed?.order) {
        reconciled++;
        console.log(`    ✓ Reconciled → Order ${refreshed.order} (status ${refreshed.status})`);
      } else {
        console.log('    ✗ Handler ran but no Order was linked — check server logs for the reason.');
      }
    } catch (e) {
      console.log(`    ✗ Reconcile failed: ${e.message}`);
    }
  }

  console.log(`\nSummary: ${paidButStuck} paid-but-stuck, ${reconciled} reconciled.`);
  if (paidButStuck && !APPLY) console.log('Re-run with --apply to create the missing orders.');
};

run()
  .catch((error) => {
    console.error('Reconcile failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
