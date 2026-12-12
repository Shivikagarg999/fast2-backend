const cron = require('node-cron');
const Razorpay = require('razorpay');
const WhatsappOrder = require('../models/whatsappOrder');

// Safety net for WhatsApp online orders: the real Order + the "paid"/confirmation
// messages are normally created by the Razorpay payment_link.paid webhook. If
// that webhook never fires (e.g. the event isn't subscribed) or fails, the
// customer is left stuck on the payment link after paying. This sweep asks
// Razorpay the true link status for recently-created unpaid WhatsApp orders and,
// for any that are actually paid, runs the exact same handler the webhook would.
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

let started = false;

const sweep = async () => {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) return;

  // Only recent ones — a payment link stays payable for a while, and we don't
  // want to re-scan ancient abandoned carts forever.
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const stuck = await WhatsappOrder.find({
    $or: [{ razorpayPaymentLinkId: { $ne: null } }, { razorpayQrCodeId: { $ne: null } }],
    order: null,
    status: { $nin: ['cod_confirmed', 'cancelled', 'undeliverable', 'expired', 'paid'] },
    createdAt: { $gte: since },
  })
    .sort({ createdAt: -1 })
    .limit(50);

  if (!stuck.length) return;

  // Required lazily to avoid a circular require at module load.
  const { handleWhatsappPaymentLinkPaid, handleWhatsappQrPaid } = require('../controllers/whatsapp/whatsappController');

  for (const wo of stuck) {
    // Paid by scanning the UPI QR?
    if (wo.razorpayQrCodeId) {
      try {
        const { items = [] } = await razorpay.qrCode.fetchAllPayments(wo.razorpayQrCodeId);
        const captured = items.find((p) => p.status === 'captured');
        if (captured) {
          const qr = await razorpay.qrCode.fetch(wo.razorpayQrCodeId);
          await handleWhatsappQrPaid(qr, captured);
          console.log(`[WA reconcile] Recovered QR-paid WhatsApp order ${wo._id} (${wo.whatsappPhone})`);
          continue;
        }
      } catch (error) {
        console.error(`[WA reconcile] QR check ${wo._id} failed: ${error?.error?.description || error.message}`);
      }
    }
    if (!wo.razorpayPaymentLinkId) continue;

    try {
      const link = await razorpay.paymentLink.fetch(wo.razorpayPaymentLinkId);
      if (link.status !== 'paid') continue;

      let paymentEntity = {};
      const paymentId = link.payments?.find((p) => p.status === 'captured')?.payment_id || link.payments?.[0]?.payment_id;
      if (paymentId) {
        try { paymentEntity = await razorpay.payments.fetch(paymentId); } catch (_) {}
      }

      await handleWhatsappPaymentLinkPaid(link, paymentEntity);
      console.log(`[WA reconcile] Recovered paid WhatsApp order ${wo._id} (${wo.whatsappPhone})`);
    } catch (error) {
      console.error(`[WA reconcile] ${wo._id} failed: ${error.message}`);
    }
  }
};

const startWhatsappOrderReconcileScheduler = () => {
  if (started) return;
  started = true;
  cron.schedule('*/2 * * * *', () => {
    sweep().catch((error) => console.error('WhatsApp order reconcile sweep failed:', error.message));
  });
  console.log('💬 WhatsApp order reconcile scheduler started (checks every 2 minutes)');
};

module.exports = { startWhatsappOrderReconcileScheduler, sweep };
