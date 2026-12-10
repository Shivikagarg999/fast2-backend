const mongoose = require('mongoose');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * Recomputes every line and total server-side so stored invoices never trust client math.
 * Discount is a flat ₹ amount per line. With pricesIncludeTax the rate is GST-inclusive (retail MRP style).
 */
function computeBillTotals(rawItems = [], { pricesIncludeTax = true, interState = false } = {}) {
  const items = [];
  const errors = [];

  rawItems.forEach((it, idx) => {
    const label = `Item ${idx + 1}`;
    const name = String(it?.name || '').trim();
    const quantity = Number(it?.quantity);
    const rate = Number(it?.rate);
    const discount = Math.max(0, Number(it?.discount) || 0);
    const gstPercent = Math.max(0, Number(it?.gstPercent) || 0);

    if (!name) errors.push(`${label}: name is required`);
    if (!(quantity > 0)) errors.push(`${label}: quantity must be greater than 0`);
    if (Number.isNaN(rate) || rate < 0) errors.push(`${label}: rate must be 0 or more`);

    const gross = (quantity || 0) * (rate || 0);
    const net = Math.max(0, gross - discount);
    let taxable;
    let tax;
    let total;
    if (pricesIncludeTax) {
      taxable = net / (1 + gstPercent / 100);
      tax = net - taxable;
      total = net;
    } else {
      taxable = net;
      tax = (net * gstPercent) / 100;
      total = net + tax;
    }

    items.push({
      product: it?.product && mongoose.Types.ObjectId.isValid(it.product) ? it.product : null,
      name,
      hsnCode: String(it?.hsnCode || ''),
      unit: String(it?.unit || ''),
      quantity: quantity || 0,
      rate: round2(rate || 0),
      discount: round2(discount),
      gstPercent,
      taxableValue: round2(taxable),
      taxAmount: round2(tax),
      total: round2(total),
    });
  });

  if (items.length === 0) errors.push('Add at least one item');

  const subtotal = round2(items.reduce((s, i) => s + i.taxableValue, 0));
  const taxTotal = round2(items.reduce((s, i) => s + i.taxAmount, 0));
  const discountTotal = round2(items.reduce((s, i) => s + i.discount, 0));
  const rawGrand = round2(items.reduce((s, i) => s + i.total, 0));
  const grandTotal = Math.round(rawGrand);

  return {
    items,
    errors,
    totals: {
      subtotal,
      discountTotal,
      taxTotal,
      cgst: interState ? 0 : round2(taxTotal / 2),
      sgst: interState ? 0 : round2(taxTotal / 2),
      igst: interState ? taxTotal : 0,
      roundOff: round2(grandTotal - rawGrand),
      grandTotal,
    },
  };
}

function paymentStatusFor(grandTotal, amountPaid) {
  if (amountPaid >= grandTotal) return 'paid';
  if (amountPaid > 0) return 'partial';
  return 'unpaid';
}

module.exports = { computeBillTotals, paymentStatusFor, round2 };
