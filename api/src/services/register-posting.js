'use strict';

const { ObjectId } = require('mongodb');

function scopeFilter(scope, saleId) {
  return { _id: new ObjectId(String(saleId)), branch_id: scope.branchId, license: scope.licenseId };
}

function pending(message) {
  // Do not report not_saved: the receipt already exists and must not be sold again.
  const error = new Error(message);
  error.code = 'register_posting_pending';
  error.status = 409;
  return error;
}

async function ready(db, scope, saleId) {
  const filter = scopeFilter(scope, saleId);
  const updated = await db.collection('sales').updateOne(
    { ...filter, 'register_posting.state': 'stock_pending' },
    { $set: { 'register_posting.state': 'ready' } }
  );
  if (!updated.matchedCount) {
    throw pending('Prodej je uložen. Stav zápisu do směny nelze potvrdit; neprodávejte znovu.');
  }
}

async function finish(db, scope, saleId) {
  const filter = scopeFilter(scope, saleId);
  const sales = db.collection('sales');
  const sale = await sales.findOne(filter);
  if (!sale) throw pending('Uložený prodej nebyl nalezen. Neopakujte prodej s novým číslem.');
  const posting = sale.register_posting;
  if (!posting || posting.state === 'posted') return;
  if (posting.state !== 'ready') {
    throw pending('Prodej je uložen, ale stav skladového zápisu není potvrzen. Neprodávejte znovu; ověřte sklad.');
  }
  if (!ObjectId.isValid(sale.cashregister_id) || !posting.entry) {
    throw pending('Prodej je uložen, ale jeho pokladní směnu nelze ověřit.');
  }
  const register = {
    _id: new ObjectId(sale.cashregister_id), branch_id: scope.branchId, license: scope.licenseId,
  };
  const entry = { ...posting.entry, sales_id: sale._id, sale_no: sale.sales_id };
  const registers = db.collection('cashregister');
  const exists = { ...register, 'register_sales.sales_id': sale._id };
  // Atomic per-register deduplication. Never append to an already closed shift.
  const result = await registers.updateOne(
    { ...register, register_status: 'Opened', 'register_sales.sales_id': { $ne: sale._id } },
    { $push: { register_sales: entry } }
  );
  if (!result.matchedCount && !(await registers.findOne(exists, { projection: { _id: 1 } }))) {
    throw pending('Prodej je uložen, ale zápis do směny čeká na ověření. Neprodávejte znovu.');
  }
  await sales.updateOne(
    { ...filter, 'register_posting.state': 'ready' },
    { $set: { 'register_posting.state': 'posted' } }
  );
}

module.exports = { ready, finish };
