// Line, charge and total maths shared by Purchase Orders and Goods Receipts.
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v, d = 0) => (v === '' || v === null || v === undefined || isNaN(Number(v)) ? d : Number(v));

function computeLine(raw, qtyField = 'quantity') {
  const qty = Math.max(0, num(raw[qtyField]));
  const rate = Math.max(0, num(raw.rate));
  const amount = r2(qty * rate);
  const discountPercent = Math.max(0, Math.min(100, num(raw.discountPercent)));
  const discountAmount = discountPercent > 0 ? r2((amount * discountPercent) / 100) : Math.min(amount, Math.max(0, r2(num(raw.discountAmount))));
  const afterDiscountAmount = r2(amount - discountAmount);
  const gstPercent = Math.max(0, num(raw.gstPercent));
  const taxAmount = r2((afterDiscountAmount * gstPercent) / 100);
  return {
    rate,
    amount,
    discountPercent,
    discountAmount,
    afterDiscountAmount,
    gstPercent,
    taxAmount,
    grossAmount: r2(afterDiscountAmount + taxAmount),
  };
}

function computeCharges(charges = []) {
  return (Array.isArray(charges) ? charges : [])
    .filter((c) => c && String(c.name || '').trim() && num(c.amount) > 0)
    .map((c) => {
      const amount = r2(Math.max(0, num(c.amount)));
      const gstPercent = Math.max(0, num(c.gstPercent));
      const taxAmount = r2((amount * gstPercent) / 100);
      return {
        name: String(c.name).trim(),
        sacCode: String(c.sacCode || '').trim(),
        amount,
        gstPercent,
        taxAmount,
        total: r2(amount + taxAmount),
      };
    });
}

function computeTotals(lines, charges, interState) {
  const sum = (arr, k) => r2(arr.reduce((s, x) => s + (Number(x[k]) || 0), 0));
  const basicAmount = sum(lines, 'amount');
  const discountAmount = sum(lines, 'discountAmount');
  const afterDiscountAmount = sum(lines, 'afterDiscountAmount');
  const otherChargesAmount = sum(charges, 'amount');
  const taxAmount = r2(sum(lines, 'taxAmount') + sum(charges, 'taxAmount'));
  const exact = r2(afterDiscountAmount + otherChargesAmount + taxAmount);
  const netAmount = Math.round(exact);
  const half = r2(taxAmount / 2);
  return {
    basicAmount,
    discountAmount,
    afterDiscountAmount,
    otherChargesAmount,
    taxAmount,
    cgst: interState ? 0 : half,
    sgst: interState ? 0 : r2(taxAmount - half),
    igst: interState ? taxAmount : 0,
    roundOff: r2(netAmount - exact),
    netAmount,
  };
}

// Two-digit GST state code at the start of a GSTIN
const gstStateCode = (gstin) => (/^\d{2}/.test(String(gstin || '')) ? String(gstin).slice(0, 2) : '');

function isInterState({ vendorGstin, vendorState, ourGstin, ourState }) {
  const a = gstStateCode(vendorGstin);
  const b = gstStateCode(ourGstin);
  if (a && b) return a !== b;
  const s1 = String(vendorState || '').trim().toLowerCase();
  const s2 = String(ourState || '').trim().toLowerCase();
  if (s1 && s2) return s1 !== s2;
  return false;
}

module.exports = { r2, num, computeLine, computeCharges, computeTotals, isInterState, gstStateCode };
