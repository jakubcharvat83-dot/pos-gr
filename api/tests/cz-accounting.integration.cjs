'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const { ObjectId } = require('mongodb');
const { computeLineTax } = require('../src/services/tax-engine');
const { lineRoundingForBranch } = require('../src/services/tax-profiles');
const { saleContribution } = require('../src/services/business-metrics');
const { registerSaleContribution } = require('../src/services/business-register-metrics');
let mongo, db, sales, context, branch, register;
before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('cz_accounting');
  await mongoose.connect(process.env.MONGODB_URI);
  db = mongoose.connection.db;
  const BaseModel = require('../src/models/base.model');
  BaseModel.getDb = async () => db;
  BaseModel.database = db;
  register = new ObjectId();
  context = { branchId: String(new ObjectId()), licenseId: String(new ObjectId()),
    userId: String(new ObjectId()), deviceId: 'cz-till', userName: 'CZ fixture', salesPrefix: 'CZ',
    stockManagement: true, allowCounterPriceOverride: false, branchSettings: { country: 'Czech Republic', sortname: 'CZ', currency: 'CZK', tax_profile_override: 'CZ' } };
  branch = { id: context.branchId, license: context.licenseId, currency: 'CZK', currencyDigits: 2, timezone: 'Europe/Prague' };
  BaseModel.currentBranch = new ObjectId(context.branchId);
  BaseModel.license = new ObjectId(context.licenseId);
  BaseModel.loggedUser = new ObjectId(context.userId);
  await db.collection('branches').insertOne({ _id: new ObjectId(context.branchId), license: new ObjectId(context.licenseId), branch_name: 'CZ fixture', sales_prefix: 'CZ', ...context.branchSettings });
  await db.collection('cashregister').insertOne({ _id: register, license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId), register_status: 'Opened', current_user_id: context.userId,
    lock_device_id: 'cz-till', register_opendate: new Date(Date.now() - 60000) });
  sales = require('../src/services/sale.service');
});
after(async () => { await mongoose.disconnect(); await mongo?.stop(); });
async function sell(lines, roundOff = false) {
  const items = [];
  for (const [price, rate] of lines) {
    const id = new ObjectId();
    await db.collection('items').insertOne({ _id: id, license: new ObjectId(context.licenseId), branch_id: new ObjectId(context.branchId), name: 'CZ ' + id, unit: 'Pc', selling_price: price, company_price: 0, available_quantity: 10, item_status: 'active', status: 1, tax: rate, tax_type: 'inclusive' });
    items.push({ item_id: String(id), item_quantity: '1', item_price_total: String(price), sale_inline_item_price: String(price), tax: rate, tax_type: 'inclusive' });
  }
  const amount = lines.reduce((s, l) => s + l[0], 0);
  const total = roundOff ? Math.round(amount) : Math.round(amount * 100) / 100;
  const result = await sales.processSale({ date: new Date(), register_id: String(register), payment_mode: 'Cash', multi_payment: { Cash: total }, customer_name: 'Walk-In-Customer', items }, '', 'Add', { ...context, roundOff });
  assert.equal(result.status, true, JSON.stringify(result));
  return db.collection('sales').findOne({ 'items.item_id': items[0].item_id });
}

test('CZ receipt and daily/register totals use stored rounded lines; cash rounding does not change VAT', async () => {
  const first = await sell([[121, 21], [112, 12], [0.03, 21], [0.03, 21]], true);
  assert.equal(first.tax, 33.02);
  assert.deepEqual(first.items.map(i => i.tax_amount), [21, 12, 0.01, 0.01]);
  assert.equal(first.sales_total, 233);
  assert.equal(first.round_off, -0.06);
  const second = await sell([[71.49, 21]], true);
  const third = await sell([[71.5, 12]], true);
  assert.equal(second.sales_total, 71);
  assert.equal(second.round_off, -0.49);
  assert.equal(third.sales_total, 72);
  assert.equal(third.round_off, 0.5);
  const documents = [first, second, third];
  const daily = documents.flatMap(s => saleContribution(s, branch).entries);
  assert.equal(daily.reduce((s, e) => s + e.billedSalesMinor, 0), 37600);
  const close = { sessionId: String(register), branchId: branch.id,
    openedAt: new Date(Date.now() - 60000).toISOString(), closedAt: new Date(Date.now() + 60000).toISOString() };
  assert.equal(documents.reduce((sum, s) => sum + registerSaleContribution(s, branch, close).billedSalesMinor, 0), 37600);
  const summary = await sales.getTaxSummaryReportData({ match: { _id: { $in: documents.map(s => s._id) } } });
  assert.deepEqual(summary.rows.map(r => [r.rate, Math.round(r.tax * 100), Math.round(r.gross * 100), Math.round(r.net * 100)]),
    [[21, 3343, 19255, 15912], [12, 1966, 18350, 16384]]);
  assert.equal(Math.round(summary.rows.reduce((s, r) => s + r.tax, 0) * 100), Math.round(documents.reduce((s, d) => s + d.tax, 0) * 100));
});

test('CZ line vectors cover inclusive/exclusive, amount/percent discounts and non-CZ parity', () => {
  const policy = lineRoundingForBranch(context.branchSettings);
  for (const [price, rate, type, extra, total, tax] of [
    [121, 21, 'inclusive', {}, 121, 21], [112, 12, 'inclusive', {}, 112, 12],
    [100.05, 21, 'exclusive', {}, 121.06, 21.01],
    [121, 21, 'inclusive', { discountAmount: 10 }, 108.9, 18.9],
    [112, 12, 'inclusive', { discountPercentage: 10 }, 100.8, 10.8],
    [0.03, 21, 'inclusive', {}, 0.03, 0.01],
  ]) {
    const r = computeLineTax({ itemAmount: price, sellingPrice: price, itemQuantity: 1,
      itemTax: rate, taxType: type, roundingPolicy: policy, ...extra });
    assert.equal(r.total, total); assert.equal(r.tax, tax); assert.equal(r.taxForItem, tax);
    assert.equal(Math.round((r.subtotal - r.discount + r.tax) * 100), Math.round(total * 100));
  }
  assert.equal(lineRoundingForBranch({ tax_profile_override: 'IN' }), undefined);
  const legacy = computeLineTax({ itemAmount: 0.03, sellingPrice: 0.03, itemQuantity: 1, itemTax: 21, taxType: 'inclusive' });
  assert.notEqual(legacy.tax, legacy.taxForItem);
});

test('checkout refuses a register from another branch before writing sale or stock', async () => {
  const foreign = new ObjectId(), item = new ObjectId();
  await db.collection('cashregister').insertOne({
    _id: foreign, license: new ObjectId(context.licenseId), branch_id: new ObjectId(),
    register_status: 'Opened', current_user_id: context.userId, lock_device_id: context.deviceId,
  });
  await db.collection('items').insertOne({
    _id:item, license:new ObjectId(context.licenseId), branch_id:new ObjectId(context.branchId),
    name:'Scoped item', unit:'Pc', selling_price:121, company_price:0, available_quantity:10,
    track_inventory:true, negative_stock:false, item_status:'active', status:1, tax:21, tax_type:'inclusive',
  });
  const result = await sales.processSale({
    date:new Date(), register_id:String(foreign), payment_mode:'Cash', multi_payment:{Cash:121},
    customer_name:'Walk-In-Customer', items:[{item_id:String(item),item_quantity:'1',item_price_total:'121',sale_inline_item_price:'121',tax:21,tax_type:'inclusive'}],
  }, '', 'Add', context);
  assert.equal(result.status,false);
  assert.equal(await db.collection('sales').countDocuments({'items.item_id':String(item)}),0);
  assert.equal((await db.collection('items').findOne({_id:item})).available_quantity,10);
  assert.equal((await db.collection('cashregister').findOne({_id:foreign})).register_sales,undefined);
});

test('retry completes a saved cash sale register posting without another stock deduction', async () => {
  const item = new ObjectId();
  await db.collection('items').insertOne({
    _id:item, license:new ObjectId(context.licenseId), branch_id:new ObjectId(context.branchId),
    name:'Recovery item', unit:'Pc', selling_price:121, company_price:0, available_quantity:10,
    track_inventory:true, negative_stock:false, item_status:'active', status:1, tax:21, tax_type:'inclusive',
  });
  const payload = {
    idempotencyKey:'cz-cash-recovery-test', date:new Date(), register_id:String(register),
    payment_mode:'Cash', multi_payment:{Cash:121}, customer_name:'Walk-In-Customer',
    items:[{item_id:String(item),item_quantity:'1',item_price_total:'121',sale_inline_item_price:'121',tax:21,tax_type:'inclusive'}],
  };
  const posting = require('../src/services/register-posting');
  const finish = posting.finish;
  posting.finish = async () => { throw new Error('injected interruption before register posting'); };
  try {
    assert.equal((await sales.processSale(structuredClone(payload),'','Add',context)).status,false);
  } finally { posting.finish = finish; }
  const sale = await db.collection('sales').findOne({'items.item_id':String(item)});
  assert.ok(sale);
  assert.equal(sale.register_posting.state,'ready');
  const guard = (await db.collection('cashregister').findOne({_id:register})).cash_sale_pending;
  assert.equal(String(guard.sale_id),String(sale._id));
  assert.equal(guard.confirmed.length,1);
  assert.equal(guard.confirmed[0].closing,9);
  assert.equal((await db.collection('items').findOne({_id:item})).cash_sale_reservations[String(sale._id)].quantity,1);
  assert.equal((await db.collection('items').findOne({_id:item})).available_quantity,9);
  const entryCount = async () => ((await db.collection('cashregister').findOne({_id:register})).register_sales || [])
    .filter(row=>String(row.sales_id)===String(sale._id)).length;
  assert.equal(await entryCount(),0);
  for(let i=0;i<2;i++) {
    const replay = await sales.processSale(structuredClone(payload),'','Add',context);
    assert.equal(replay.status,true,JSON.stringify(replay));
    assert.equal(String(replay.data._id),String(sale._id));
  }
  assert.equal(await entryCount(),1);
  assert.equal((await db.collection('cashregister').findOne({_id:register})).cash_sale_pending,undefined);
  assert.equal((await db.collection('items').findOne({_id:item})).cash_sale_reservations?.[String(sale._id)],undefined);
  assert.equal((await db.collection('items').findOne({_id:item})).available_quantity,9);
  assert.equal((await db.collection('sales').findOne({_id:sale._id})).register_posting.state,'posted');
  assert.equal(await db.collection('sales').countDocuments({'items.item_id':String(item)}),1);
});

test('posting recovery is idempotent after lost final acknowledgement and refuses uncertain stock', async () => {
  const posting = require('../src/services/register-posting');
  const scope = {branchId:new ObjectId(context.branchId),licenseId:new ObjectId(context.licenseId)};
  const sale = await db.collection('sales').findOne({'register_posting.state':'posted'});
  assert.ok(sale);
  const filter = {_id:sale._id};
  const count = async () => (await db.collection('cashregister').findOne({_id:register})).register_sales
    .filter(x=>String(x.sales_id)===String(sale._id)).length;
  await db.collection('sales').updateOne(filter,{$set:{'register_posting.state':'ready'}});
  await Promise.all([posting.finish(db,scope,sale._id),posting.finish(db,scope,sale._id)]);
  assert.equal(await count(),1);
  assert.equal((await db.collection('sales').findOne(filter)).register_posting.state,'posted');
  await db.collection('sales').updateOne(filter,{$set:{'register_posting.state':'stock_pending'}});
  await assert.rejects(posting.finish(db,scope,sale._id),{code:'register_posting_pending'});
  assert.equal(await count(),1);
  await db.collection('sales').updateOne(filter,{$set:{'register_posting.state':'posted'}});
});

test('lost sale insert acknowledgement does not restore already sold stock', async () => {
  const item = new ObjectId();
  await db.collection('items').insertOne({
    _id:item, license:new ObjectId(context.licenseId), branch_id:new ObjectId(context.branchId),
    name:'Lost acknowledgement', unit:'Pc', selling_price:121, company_price:0, available_quantity:10,
    track_inventory:true, negative_stock:false, item_status:'active', status:1, tax:21, tax_type:'inclusive',
  });
  const payload = {
    idempotencyKey:'cz-cash-insert-ack-test', date:new Date(), register_id:String(register),
    payment_mode:'Cash', multi_payment:{Cash:121}, customer_name:'Walk-In-Customer',
    items:[{item_id:String(item),item_quantity:'1',item_price_total:'121',sale_inline_item_price:'121',tax:21,tax_type:'inclusive'}],
  };
  const repository = require('../src/repositories/sale.repository');
  const create = repository.createSaleUnique;
  repository.createSaleUnique = async function (...args) {
    await create.apply(this,args);
    throw new Error('injected loss of successful insert acknowledgement');
  };
  let result;
  try {
    result = await sales.processSale(structuredClone(payload),'','Add',context);
  } finally { repository.createSaleUnique = create; }
  const sale = await db.collection('sales').findOne({'items.item_id':String(item)});
  assert.ok(sale);
  assert.equal((await db.collection('items').findOne({_id:item})).available_quantity,9);
  assert.equal(result.status,true,JSON.stringify(result));
  assert.equal(sale.register_posting.state,'posted');
  const replay = await sales.processSale(structuredClone(payload),'','Add',context);
  assert.equal(replay.status,true);
  assert.equal(String(replay.data._id),String(sale._id));
  assert.equal((await db.collection('items').findOne({_id:item})).available_quantity,9);
  assert.equal((await db.collection('cashregister').findOne({_id:register})).register_sales.filter(x=>String(x.sales_id)===String(sale._id)).length,1);
});

test('interruption after a stock debit before sale insert leaves evidence and blocks blind retry', async () => {
  const item = new ObjectId(), till = new ObjectId();
  await db.collection('cashregister').insertOne({
    _id:till, license:new ObjectId(context.licenseId), branch_id:new ObjectId(context.branchId),
    register_status:'Opened',current_user_id:context.userId,lock_device_id:context.deviceId,
  });
  await db.collection('items').insertOne({
    _id:item, license:new ObjectId(context.licenseId), branch_id:new ObjectId(context.branchId),
    name:'Interrupted reservation', unit:'Pc', selling_price:121, company_price:0, available_quantity:10,
    track_inventory:true, negative_stock:false, item_status:'active', status:1, tax:21, tax_type:'inclusive',
  });
  const payload = {
    idempotencyKey:'cz-cash-before-insert', date:new Date(), register_id:String(till),
    payment_mode:'Cash', multi_payment:{Cash:121}, customer_name:'Walk-In-Customer',
    items:[{item_id:String(item),item_quantity:'1',item_price_total:'121',sale_inline_item_price:'121',tax:21,tax_type:'inclusive'}],
  };
  const ItemRepository = require('../src/repositories/item.repository');
  const deduct = ItemRepository.prototype.deductStockIfAvailable;
  ItemRepository.prototype.deductStockIfAvailable = async function (...args) {
    await deduct.apply(this,args);
    throw new Error('injected interruption after debit before reservation acknowledgement');
  };
  try {
    assert.equal((await sales.processSale(structuredClone(payload),'','Add',context)).status,false);
  } finally { ItemRepository.prototype.deductStockIfAvailable = deduct; }
  const doc = await db.collection('cashregister').findOne({_id:till});
  assert.ok(doc.cash_sale_pending);
  assert.equal(String(doc.cash_sale_pending.planned[0].item_id),String(item));
  assert.equal(doc.cash_sale_pending.planned[0].quantity,1);
  assert.equal(doc.cash_sale_pending.confirmed.length,0);
  const receipt = (await db.collection('items').findOne({_id:item})).cash_sale_reservations?.[String(doc.cash_sale_pending.sale_id)];
  assert.equal(receipt?.quantity,1);
  assert.equal(await db.collection('sales').countDocuments({'items.item_id':String(item)}),0);
  assert.equal((await db.collection('items').findOne({_id:item})).available_quantity,9);
  for (const idempotencyKey of [payload.idempotencyKey,'another-request']) {
    assert.equal((await sales.processSale({...structuredClone(payload),idempotencyKey},'','Add',context)).status,false);
  }
  assert.equal((await db.collection('items').findOne({_id:item})).available_quantity,9);
  assert.equal(await db.collection('sales').countDocuments({'items.item_id':String(item)}),0);
});

test('definitively rejected second stock reservation restores the first and releases the fence', async () => {
  const till = new ObjectId(), first = new ObjectId(), second = new ObjectId();
  await db.collection('cashregister').insertOne({
    _id:till, license:new ObjectId(context.licenseId), branch_id:new ObjectId(context.branchId),
    register_status:'Opened',current_user_id:context.userId,lock_device_id:context.deviceId,
  });
  for (const item of [first,second]) {
    await db.collection('items').insertOne({
      _id:item, license:new ObjectId(context.licenseId), branch_id:new ObjectId(context.branchId),
      name:'Reservation rollback '+item, unit:'Pc', selling_price:121, company_price:0, available_quantity:10,
      track_inventory:true, negative_stock:false, item_status:'active', status:1, tax:21, tax_type:'inclusive',
    });
  }
  const payload = {
    idempotencyKey:'cz-cash-confirmed-rejection', date:new Date(), register_id:String(till),
    payment_mode:'Cash', multi_payment:{Cash:242}, customer_name:'Walk-In-Customer',
    items:[first,second].map(item=>({item_id:String(item),item_quantity:'1',item_price_total:'121',sale_inline_item_price:'121',tax:21,tax_type:'inclusive'})),
  };
  const ItemRepository = require('../src/repositories/item.repository');
  const deduct = ItemRepository.prototype.deductStockIfAvailable;
  let calls = 0;
  ItemRepository.prototype.deductStockIfAvailable = async function (...args) {
    if (++calls === 2) return null;
    return deduct.apply(this,args);
  };
  try {
    assert.equal((await sales.processSale(structuredClone(payload),'','Add',context)).status,false);
  } finally { ItemRepository.prototype.deductStockIfAvailable = deduct; }
  assert.equal(calls,2);
  assert.equal((await db.collection('cashregister').findOne({_id:till})).cash_sale_pending,undefined);
  assert.equal((await db.collection('items').findOne({_id:first})).available_quantity,10);
  assert.equal((await db.collection('items').findOne({_id:second})).available_quantity,10);
  assert.deepEqual((await db.collection('items').findOne({_id:first})).cash_sale_reservations,{});
  assert.equal(await db.collection('sales').countDocuments({'items.item_id':{$in:[String(first),String(second)]}}),0);
  assert.equal((await sales.processSale(structuredClone(payload),'','Add',context)).status,true);
  assert.equal((await db.collection('cashregister').findOne({_id:till})).cash_sale_pending,undefined);
  assert.equal((await db.collection('items').findOne({_id:first})).available_quantity,9);
  assert.equal((await db.collection('items').findOne({_id:second})).available_quantity,9);
});

test('scoped stock receipt prevents duplicate debit and duplicate compensation', async () => {
  const ItemRepository = require('../src/repositories/item.repository');
  const repo = new ItemRepository();
  const item = new ObjectId(), attempt = new ObjectId();
  const options = {cashSaleId:attempt,branchId:new ObjectId(context.branchId),licenseId:new ObjectId(context.licenseId)};
  const items = db.collection('items');
  await items.insertOne({_id:item,branch_id:options.branchId,license:options.licenseId,available_quantity:10,track_inventory:true,negative_stock:false});
  assert.equal(await repo.deductStockIfAvailable(item,2,{...options,branchId:new ObjectId()}),null);
  const deducted = await repo.deductStockIfAvailable(item,2,options);
  assert.equal(deducted.available_quantity,8);
  assert.equal(await repo.deductStockIfAvailable(item,2,options),null);
  assert.equal((await items.findOne({_id:item})).available_quantity,8);
  assert.equal((await repo.undoCashSaleReservation(item,3,options)).matchedCount,0);
  assert.equal((await repo.undoCashSaleReservation(item,2,{...options,licenseId:new ObjectId()})).matchedCount,0);
  assert.equal((await repo.undoCashSaleReservation(item,2,options)).matchedCount,1);
  assert.equal((await repo.undoCashSaleReservation(item,2,options)).matchedCount,0);
  const doc = await items.findOne({_id:item});
  assert.equal(doc.available_quantity,10);
  assert.deepEqual(doc.cash_sale_reservations,{});
});

test('absolute stock edits cannot overwrite an unresolved cash reservation', async () => {
  const ItemRepository = require('../src/repositories/item.repository');
  const repo = new ItemRepository(), item = new ObjectId(), attempt = new ObjectId();
  const options = {cashSaleId:attempt,branchId:new ObjectId(context.branchId),licenseId:new ObjectId(context.licenseId)};
  const items = db.collection('items');
  await items.insertOne({_id:item,branch_id:options.branchId,license:options.licenseId,available_quantity:10,track_inventory:true});
  assert.equal((await repo.deductStockIfAvailable(item,2,options)).available_quantity,8);
  const edit = await repo.updateItemQuantity(item,10,context);
  assert.equal(edit.status,false,'stale absolute quantity must be rejected during a pending sale');
  assert.equal((await items.findOne({_id:item})).available_quantity,8);
  assert.equal((await repo.undoCashSaleReservation(item,2,options)).matchedCount,1);
  assert.equal((await items.findOne({_id:item})).available_quantity,10);
  assert.equal((await repo.updateItemQuantity(item,11,context)).status,true);
  assert.equal((await items.findOne({_id:item})).available_quantity,11);
});

test('CSV reimport cannot overwrite a pending cash reservation', async () => {
  const ItemRepository = require('../src/repositories/item.repository');
  const repo = new ItemRepository();
  repo.checkPlan = async () => 100;
  const row = {name:'Reservation import',itemid:'RES-IMPORT',category_name:'Fixture',
    discount_amount:0,discount_percentage:0,tax:0,tax_type:'exclusive',mrp_price:10,
    company_price:5,selling_price:10,available_quantity:10,unit:'Pc',sort_order:0};
  assert.equal((await repo.importItems([{...row}],context)).status,true);
  const items = db.collection('items');
  const item = await items.findOne({itemid:row.itemid});
  await items.updateOne({_id:item._id},{$set:{track_inventory:true}});
  const options = {cashSaleId:new ObjectId(),branchId:new ObjectId(context.branchId),licenseId:new ObjectId(context.licenseId)};
  assert.equal((await repo.deductStockIfAvailable(item._id,2,options)).available_quantity,8);
  await repo.importItems([{...row}],context);
  assert.equal((await items.findOne({_id:item._id})).available_quantity,8);
  await repo.undoCashSaleReservation(item._id,2,options);
  assert.equal((await items.findOne({_id:item._id})).available_quantity,10);
});
