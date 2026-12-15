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

function registerScope(scope, registerId) {
  return { _id: new ObjectId(String(registerId)), branch_id: scope.branchId, license: scope.licenseId };
}

async function begin(db, scope, registerId, sale, actor, deviceId, planned) {
  const filter = {
    ...registerScope(scope, registerId), register_status: 'Opened',
    current_user_id: { $in: [actor, String(actor)] },
    lock_device_id: String(deviceId || 'unknown'),
    cash_sale_pending: { $exists: false },
  };
  const result = await db.collection('cashregister').updateOne(filter, {
    $set: { cash_sale_pending: {
      sale_id: sale._id, request_key: sale.idempotency_key,
      payload_hash: sale.submission_payload_hash, started_at: new Date(),
      planned, confirmed: [],
    } },
  });
  if (!result.matchedCount) {
    throw pending('Pokladna není dostupná nebo má nedokončený prodej. Neopakujte prodej bez ověření.');
  }
}

async function confirmReservation(db, scope, registerId, saleId, reservation) {
  const result = await db.collection('cashregister').updateOne({
    ...registerScope(scope, registerId), register_status: 'Opened',
    'cash_sale_pending.sale_id': saleId,
  }, { $push: { 'cash_sale_pending.confirmed': reservation } });
  if (!result.matchedCount) throw pending('Nelze potvrdit skladovou rezervaci. Ověřte prodej a sklad.');
}

async function release(db, scope, registerId, saleId) {
  const id = new ObjectId(String(saleId));
  const filter = { ...registerScope(scope, registerId), 'cash_sale_pending.sale_id': id };
  const registers = db.collection('cashregister');
  const current = await registers.findOne(filter, { projection: { cash_sale_pending: 1 } });
  if (!current) return;
  // Only release is called after a confirmed rollback or posted sale.
  // Remove temporary receipts only for this exact attempt and scope.
  const itemIds = (current.cash_sale_pending.planned || []).map(row => row.item_id);
  const marker = 'cash_sale_reservations.' + String(id);
  if (itemIds.length) {
    await db.collection('items').updateMany({
      _id: { $in: itemIds }, branch_id: scope.branchId, license: scope.licenseId,
      [marker]: { $exists: true },
    }, { $unset: { [marker]: '' } });
  }
  await registers.updateOne(filter, { $unset: { cash_sale_pending: '' } });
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
  if (!posting) return;
  if (posting.state === 'posted') {
    if (ObjectId.isValid(sale.cashregister_id)) await release(db, scope, sale.cashregister_id, sale._id);
    return;
  }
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
  const marked = await sales.updateOne(
    { ...filter, 'register_posting.state': 'ready' },
    { $set: { 'register_posting.state': 'posted' } }
  );
  if (!marked.matchedCount && !(await sales.findOne({ ...filter, 'register_posting.state': 'posted' }))) {
    throw pending('Nelze potvrdit dokončení zápisu prodeje.');
  }
  await release(db, scope, sale.cashregister_id, sale._id);
}

module.exports = { begin, confirmReservation, release, ready, finish };
