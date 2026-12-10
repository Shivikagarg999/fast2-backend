const crypto = require('crypto');

// EAN-13 check digit for a 12 digit body.
function ean13CheckDigit(body12) {
  const sum = body12
    .split('')
    .reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
  return String((10 - (sum % 10)) % 10);
}

// Prefix "20" is in the GS1 range reserved for in-store use, so generated codes
// never collide with a manufacturer's printed barcode.
function randomInStoreEan13() {
  const body = `20${String(crypto.randomInt(0, 1e10)).padStart(10, '0')}`;
  return body + ean13CheckDigit(body);
}

async function generateUniqueBarcode(Product) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = randomInStoreEan13();
    if (!(await Product.exists({ barcode: code }))) return code;
  }
  throw new Error('Could not generate a unique barcode');
}

const normalizeBarcode = (value) => String(value ?? '').trim();

const isValidBarcode = (value) => /^[A-Za-z0-9\-._]{3,48}$/.test(value);

// The same manufacturer barcode may exist in many shops, so uniqueness is per shop/seller.
async function findBarcodeConflict(Product, barcode, { shop, seller }, excludeId) {
  const owners = [];
  if (shop) owners.push({ shop });
  if (seller) owners.push({ seller });
  if (owners.length === 0) return null;
  const query = { barcode, $or: owners };
  if (excludeId) query._id = { $ne: excludeId };
  return Product.findOne(query).select('name').lean();
}

module.exports = {
  ean13CheckDigit,
  randomInStoreEan13,
  generateUniqueBarcode,
  normalizeBarcode,
  isValidBarcode,
  findBarcodeConflict,
};
