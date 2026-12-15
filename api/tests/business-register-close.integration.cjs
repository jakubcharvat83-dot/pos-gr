'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');
const BaseModel = require('../src/models/base.model');
const { createBusinessAccess } = require('../src/services/business-access');
const { readRegisterClose } = require('../src/services/business-register-close');
const { prepareDesktopRegisterSummary } = require('../src/services/business-register-summary');
let mongo, client, db, RegisterRepository;
before(async () => {
  mongo = await MongoMemoryServer.create({
    binary: process.env.MONGOMS_SYSTEM_BINARY
      ? { systemBinary: process.env.MONGOMS_SYSTEM_BINARY }
      : {},
  });
  client = await MongoClient.connect(mongo.getUri());
  BaseModel.mongoClient = client;
  BaseModel.database = client.db('close_bootstrap');
  RegisterRepository = require('../src/repositories/register.repository');
});
beforeEach(() => {
  db = client.db('register_close_' + new ObjectId());
  BaseModel.database = db;
});
after(async () => {
  await client?.close();
  await mongo?.stop();
  BaseModel.mongoClient = null;
  BaseModel.database = null;
});
async function fixture() {
  const license = new ObjectId(),
    branch = {
      _id: new ObjectId(),
      license,
      branch_name: 'Central',
      currency: 'INR',
      time_zone: 'Asia/Kolkata',
    };
  const user = {
    _id: new ObjectId(),
    license,
    activate: true,
    usertype: 'cashier',
    branch_access: [{ branch_id: branch._id }],
    access: { dashboard: { read: true, financials: true } },
  };
  await db.collection('branches').insertOne(branch);
  await db.collection('users').insertOne(user);
  const context = await createBusinessAccess(db).contextFor(user),
    branchId = String(branch._id);
  const repository = new RegisterRepository({
    branchId: branch._id,
    licenseId: license,
    user,
    getCollection: async (name) => db.collection(name),
  });
  const opened = await repository.registeraddInsert({
    register_Id: String(new ObjectId()),
    register_name: 'Main till',
    opening_float: '100',
    lock_device_id: 'till-a',
  });
  assert.equal(opened.status, true);
  return { repository, context, branchId, sessionId: opened.data, user };
}
test('the actual close writer creates a stable scoped fact only after authorized close', async () => {
  const f = await fixture();
  assert.equal(await readRegisterClose(db, f.context, f.branchId, f.sessionId), null);
  const refused = await f.repository.registercloseUpdate({
    cash_register_id: f.sessionId,
    lock_device_id: 'wrong-till',
  });
  assert.equal(refused.statusCode, 409);
  assert.equal(await readRegisterClose(db, f.context, f.branchId, f.sessionId), null);
  const closed = await f.repository.registercloseUpdate({
    cash_register_id: f.sessionId,
    lock_device_id: 'till-a',
  });
  assert.equal(closed.status, true);
  const fact = await readRegisterClose(db, f.context, f.branchId, f.sessionId);
  assert.equal(fact.sessionId, f.sessionId);
  assert.equal(fact.registerName, 'Main till');
  assert.equal(fact.closedAt, closed.data.register_closedate.toISOString());
  assert.equal(Date.parse(fact.eligibleAt) - Date.parse(fact.closedAt), 600000);
  assert.equal('closing_expected' in fact, false);
  const duplicate = await f.repository.registercloseUpdate({
    cash_register_id: f.sessionId,
    lock_device_id: 'till-a',
  });
  assert.equal(duplicate.statusCode, 409);
  assert.deepEqual(await readRegisterClose(db, f.context, f.branchId, f.sessionId), fact);
  const source = await db.collection('cashregister').findOne({ _id: new ObjectId(f.sessionId) });
  const next = await f.repository.registeraddInsert({
    register_Id: String(source.register_id),
    register_name: 'Main till',
    opening_float: '100',
    lock_device_id: 'till-a',
  });
  assert.equal(next.status, true);
  assert.notEqual(next.data, f.sessionId);
  assert.equal(await readRegisterClose(db, f.context, f.branchId, next.data), null);
  // Another session may be open in this branch. This fact makes no branch-close claim.
  assert.deepEqual(await readRegisterClose(db, f.context, f.branchId, f.sessionId), fact);
});
test('source rechecks reject lost access and withdraw a reopened or removed close', async () => {
  const f = await fixture();
  assert.equal(
    (
      await f.repository.registercloseUpdate({
        cash_register_id: f.sessionId,
        lock_device_id: 'till-a',
      })
    ).status,
    true
  );
  assert.ok(await readRegisterClose(db, f.context, f.branchId, f.sessionId));
  await db.collection('users').updateOne({ _id: f.user._id }, { $set: { access: {} } });
  const current = await createBusinessAccess(db).contextFor(
    await db.collection('users').findOne({ _id: f.user._id })
  );
  await assert.rejects(readRegisterClose(db, current, f.branchId, f.sessionId), {
    code: 'access_denied',
  });
  await assert.rejects(readRegisterClose(db, f.context, String(new ObjectId()), f.sessionId), {
    code: 'access_denied',
  });
  assert.equal(
    await readRegisterClose(
      db,
      { ...f.context, businessId: String(new ObjectId()) },
      f.branchId,
      f.sessionId
    ),
    null
  );
  await db
    .collection('cashregister')
    .updateOne({ _id: new ObjectId(f.sessionId) }, { $set: { register_status: 'Opened' } });
  assert.equal(await readRegisterClose(db, f.context, f.branchId, f.sessionId), null);
  await db.collection('cashregister').deleteOne({ _id: new ObjectId(f.sessionId) });
  assert.equal(await readRegisterClose(db, f.context, f.branchId, f.sessionId), null);
});

test('desktop preparation observes grace, includes older-invoice refunds and rejects ambiguous return sessions', async () => {
  const f = await fixture(),
    priorDesktop = process.env.POSNIC_DESKTOP;
  const branch = { ...f.context.branches[0], license: f.context.businessId };
  try {
    delete process.env.POSNIC_DESKTOP;
    await assert.rejects(prepareDesktopRegisterSummary(db, branch, f.sessionId), {
      code: 'desktop_required',
    });
    process.env.POSNIC_DESKTOP = '1';
    const source = await db.collection('cashregister').findOne({ _id: new ObjectId(f.sessionId) });
    await db.collection('sales').insertOne({
      _id: new ObjectId(),
      license: source.license,
      branch_id: source.branch_id,
      cashregister_id: f.sessionId,
      date: source.register_opendate,
      updated_date: source.register_opendate,
      sale_process: 'Add',
      sales_total: '100.00',
      items_return_total: 0,
      items_return: [],
    });
    const closed = await f.repository.registercloseUpdate({
      cash_register_id: f.sessionId,
      lock_device_id: 'till-a',
    });
    assert.equal(closed.status, true);
    await assert.rejects(prepareDesktopRegisterSummary(db, branch, f.sessionId), {
      code: 'close_grace_pending',
    });
    const now = () => closed.data.register_closedate.getTime() + 11 * 60000;
    const first = await prepareDesktopRegisterSummary(db, branch, f.sessionId, { now });
    assert.equal(first.billedSalesMinor, 10000);
    assert.equal(first.completedSales, 1);
    assert.equal(first.sourceComplete, false);
    const oldId = new ObjectId(),
      oldDate = new Date(source.register_opendate.getTime() - 86400000);
    await db.collection('sales').insertOne({
      _id: oldId,
      license: source.license,
      branch_id: source.branch_id,
      cashregister_id: String(new ObjectId()),
      date: oldDate,
      updated_date: closed.data.register_closedate,
      sale_process: 'PartialReturn',
      sales_total: '50.00',
      items_return_total: '20.00',
      items_return: [
        {
          returnArray: {
            returnObjId: new ObjectId(),
            returnDate: closed.data.register_closedate,
            itemsTotalAmount: '20.00',
          },
        },
      ],
    });
    await assert.rejects(prepareDesktopRegisterSummary(db, branch, f.sessionId, { now }), {
      code: 'return_register_unavailable',
    });
    // Contract fixture only: the current refund writer does not yet provide this field.
    await db
      .collection('sales')
      .updateOne(
        { _id: oldId },
        { $set: { 'items_return.0.returnArray.cashregister_id': f.sessionId } }
      );
    const second = await prepareDesktopRegisterSummary(db, branch, f.sessionId, { now });
    assert.equal(second.billedSalesMinor, 10000);
    assert.equal(second.refundsMinor, 2000);
    assert.equal(second.salesAfterReturnsMinor, 8000);
    assert.equal(second.completedSales, 1);
    assert.equal(second.sourceDocuments, 2);
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(
      prepareDesktopRegisterSummary(db, branch, f.sessionId, { now, signal: cancelled.signal }),
      { code: 'cancelled' }
    );
  } finally {
    if (priorDesktop === undefined) delete process.env.POSNIC_DESKTOP;
    else process.env.POSNIC_DESKTOP = priorDesktop;
  }
});

test('cash movement server rejects malformed amounts and overdraw, preserving fractional balance', async () => {
  const f = await fixture();
  const move = (values) => f.repository.registerInOutDetail({
    cash_register_id: f.sessionId, lock_device_id: 'till-a', ...values,
  });
  for (const invalid of ['-1', '1x', '1.001', 'Infinity', 'NaN', true, {}]) {
    assert.equal((await move({in_amount: invalid})).status, false);
  }
  assert.equal((await move({in_amount: '0.50'})).status, true);
  assert.equal((await move({out_amount: '100.51'})).status, false);
  assert.equal((await move({out_amount: '100.50', lock_device_id: 'wrong-till'})).status, false);
  assert.equal((await move({out_amount: '100.50'})).status, true);
  assert.equal((await move({out_amount: '0.01'})).status, false);
  const doc = await db.collection('cashregister').findOne({_id: new ObjectId(f.sessionId)});
  assert.equal(doc.cashInOutDetail.length, 2);
  assert.equal(f.repository._expectedCashAtClose(doc), 0);
});

test('two simultaneous withdrawals cannot spend the same available cash', async () => {
  const f = await fixture();
  const data = {cash_register_id: f.sessionId, lock_device_id: 'till-a', out_amount: '75'};
  const results = await Promise.all([
    f.repository.registerInOutDetail(data), f.repository.registerInOutDetail(data),
  ]);
  assert.equal(results.filter(r => r.status === true).length, 1);
  assert.equal(results.filter(r => r.status === false).length, 1);
  const doc = await db.collection('cashregister').findOne({_id: new ObjectId(f.sessionId)});
  assert.equal(doc.cashInOutDetail.length, 1);
  assert.equal(f.repository._expectedCashAtClose(doc), 25);
});

test('close refuses a stale snapshot after a concurrent cash movement and can be retried', async () => {
  const f = await fixture();
  const collection = db.collection('cashregister');
  const getCollection = f.repository.model.getCollection;
  let injected = false;
  f.repository.model.getCollection = async (name) => {
    const actual = await getCollection(name);
    if (name !== 'cashregister') return actual;
    return {
      findOne: async (...args) => {
        const snapshot = await actual.findOne(...args);
        if (!injected && snapshot) {
          injected = true;
          await collection.updateOne({_id: new ObjectId(f.sessionId)}, {
            $push: {cashInOutDetail: {cashin_amount: 25, cashout_amount: 0}},
          });
        }
        return snapshot;
      },
      updateOne: (...args) => actual.updateOne(...args),
    };
  };
  const args = {cash_register_id: f.sessionId, lock_device_id: 'till-a'};
  const refused = await f.repository.registercloseUpdate(args);
  assert.equal(refused.status, false);
  assert.equal(refused.statusCode, 409);
  assert.equal((await collection.findOne({_id: new ObjectId(f.sessionId)})).register_status, 'Opened');
  f.repository.model.getCollection = getCollection;
  const closed = await f.repository.registercloseUpdate(args);
  assert.equal(closed.status, true);
  assert.equal(closed.data.closing_expected, 125);
});

test('counted cash cannot be changed after close or by another device', async () => {
  const f = await fixture();
  const count = (value, extra = {}) => f.repository.registerCountedAmount({
    register_row_Id: f.sessionId, payment_Type: 'cash', countedAmount: value,
    lock_device_id: 'till-a', ...extra,
  });
  assert.equal((await count('90', {lock_device_id:'wrong-till'})).status, false);
  assert.equal((await count('100.00')).status, true);
  assert.equal((await count('99.50')).status, true);
  const closed = await f.repository.registercloseUpdate({
    cash_register_id:f.sessionId, lock_device_id:'till-a',
  });
  assert.equal(closed.data.closing_counted,99.5);
  assert.equal((await count('500')).status,false);
  const doc = await db.collection('cashregister').findOne({_id:new ObjectId(f.sessionId)});
  assert.equal(doc.countedAmount.length,1);
  assert.equal(doc.countedAmount[0].value,99.5);
  assert.equal(doc.closing_counted,99.5);
});

test('parallel initial cash counts do not create duplicate payment entries', async () => {
  const f = await fixture();
  const args = {register_row_Id:f.sessionId,payment_Type:'cash',lock_device_id:'till-a'};
  const results = await Promise.all([
    f.repository.registerCountedAmount({...args,countedAmount:90}),
    f.repository.registerCountedAmount({...args,countedAmount:95}),
  ]);
  assert.ok(results.some(r=>r.status));
  const doc = await db.collection('cashregister').findOne({_id:new ObjectId(f.sessionId)});
  assert.equal(doc.countedAmount.length,1);
  assert.ok([90,95].includes(doc.countedAmount[0].value));
});

test('close refuses a persisted sale with an unresolved register posting', async () => {
  const f = await fixture();
  const id = new ObjectId();
  const doc = await db.collection('cashregister').findOne({_id:new ObjectId(f.sessionId)});
  await db.collection('sales').insertOne({
    _id:id, branch_id:doc.branch_id,license:doc.license,cashregister_id:f.sessionId,
    register_posting:{state:'ready',entry:{register_amount:25}},
  });
  const result = await f.repository.registercloseUpdate({
    cash_register_id:f.sessionId,lock_device_id:'till-a',
  });
  assert.equal(result.status,false);
  assert.equal(result.statusCode,409);
  assert.equal((await db.collection('cashregister').findOne({_id:doc._id})).register_status,'Opened');
});

test('close refuses pre-insert cash sale fence, including one created during close', async () => {
  const f = await fixture();
  const collection = db.collection('cashregister');
  const id = new ObjectId(f.sessionId);
  const marker = {sale_id:new ObjectId(), request_key:'in-flight-test', planned:[], confirmed:[]};
  const getCollection = f.repository.model.getCollection;
  let injected = false;
  f.repository.model.getCollection = async (name) => {
    const actual = await getCollection(name);
    if (name !== 'cashregister') return actual;
    return {
      findOne: (...args) => actual.findOne(...args),
      updateOne: async (...args) => {
        if (!injected) {
          injected = true;
          await collection.updateOne({_id:id},{$set:{cash_sale_pending:marker}});
        }
        return actual.updateOne(...args);
      },
    };
  };
  const args = {cash_register_id:f.sessionId,lock_device_id:'till-a'};
  try {
    assert.equal((await f.repository.registercloseUpdate(args)).statusCode,409);
  } finally { f.repository.model.getCollection = getCollection; }
  assert.equal((await collection.findOne({_id:id})).register_status,'Opened');
  assert.equal((await f.repository.registercloseUpdate(args)).statusCode,409);
  assert.deepEqual((await collection.findOne({_id:id})).cash_sale_pending,marker);
});
