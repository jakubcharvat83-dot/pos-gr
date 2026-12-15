'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');
const { once } = require('events');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId, BSON } = require('mongodb');
const RestoreRecovery = require('../../src/restore-recovery');
let mongo, client;
before(async () => {
  mongo = await MongoMemoryServer.create();
  client = await MongoClient.connect(mongo.getUri());
});
after(async () => { await client?.close(); await mongo?.stop(); });
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'posnic-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const database = 'recovery_' + new ObjectId();
  const db = client.db(database);
  t.after(() => db.dropDatabase());
  const doc = { _id: new ObjectId(), sku: 'original', at: new Date('2026-12-14T08:00:00Z'), amount: BSON.Decimal128.fromString('71.49'), large: BSON.Long.fromString('9223372036854775806') };
  await db.collection('sales').insertOne(doc);
  await db.collection('sales').createIndex({ sku: 1 }, { unique: true });
  await db.createCollection('empty', { validator: { n: { $type: 'string' } } });
  const recovery = new RestoreRecovery(root, database);
  recovery.stage([{ name: 'sales', docs: [{ _id: doc._id, sku: 'replacement' }] },
    { name: 'introduced', docs: [{ n: 'new' }] }], true);
  return { root, database, db, doc, recovery };
}
async function crash(f, phase) {
  const child = fork(path.join(__dirname, 'fixtures/restore-crash-worker.cjs'),
    [mongo.getUri(), f.root, f.database, phase], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let errors = '';
  child.stderr.on('data', b => errors += b);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Checkpoint timeout: ' + phase + errors)), 20000);
      child.once('message', value => { clearTimeout(timer); value === phase ? resolve() : reject(new Error('Unexpected ' + value)); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error('Worker exited ' + code + errors)); });
    });
  } finally {
    const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  }
}
async function original(f) {
  assert.deepEqual(await f.db.collection('sales').findOne({}), f.doc);
  assert.equal(await f.db.collection('sales').countDocuments(), 1);
  const indexes = await f.db.collection('sales').indexes();
  assert.equal(indexes.find(i => i.name === 'sku_1').unique, true);
  const empty = await f.db.listCollections({ name: 'empty' }).next();
  assert.deepEqual(empty.options.validator, { n: { $type: 'string' } });
  assert.equal(await f.db.listCollections({ name: 'introduced' }).hasNext(), false);
}
for (const phase of ['mark:prepared', 'drop', 'insert']) {
  test('SIGKILL after ' + phase + ' rolls back BSON, collections and indexes before reopening', async t => {
    const f = await fixture(t);
    await crash(f, phase);
    assert.deepEqual(await f.recovery.run(f.db), { recovered: true });
    await original(f);
    assert.deepEqual(await f.recovery.run(f.db), { skipped: true });
  });
}
test('SIGKILL before the journal leaves old data untouched and the request can finish', async t => {
  const f = await fixture(t);
  await crash(f, 'mark:preparing');
  await original(f);
  assert.deepEqual(await f.recovery.run(f.db), { restored: true });
  assert.equal((await f.db.collection('sales').findOne({})).sku, 'replacement');
  assert.equal(await f.db.collection('introduced').countDocuments(), 1);
});
test('a second SIGKILL during rollback is recoverable on another startup', async t => {
  const f = await fixture(t);
  await crash(f, 'insert');
  await crash(f, 'drop');
  await f.recovery.run(f.db);
  await original(f);
});
test('damaged rollback fails closed before touching the database', async t => {
  const f = await fixture(t);
  await crash(f, 'mark:prepared');
  await f.db.collection(RestoreRecovery.JOURNAL_COLLECTION).updateOne({kind:'snapshot'}, {$set:{bytes:new BSON.Binary(Buffer.from('broken'))}});
  await assert.rejects(f.recovery.run(f.db), /damaged/);
  await original(f);
  assert.equal((await f.db.collection(RestoreRecovery.JOURNAL_COLLECTION).findOne({_id:'journal'})).phase, 'prepared');
});
test('duplicate insert failure restores the original database and preserves unique indexes', async t => {
  const f = await fixture(t);
  f.recovery.removeRequest();
  f.recovery.stage([{ name: 'sales', docs: [{ sku: 'same' }, { sku: 'same' }] }], true);
  await assert.rejects(f.recovery.run(f.db), /original database recovered/);
  await original(f);
});
test('insufficient snapshot space fails before database mutation', async t => {
  const f = await fixture(t);
  const originalStat = fs.statfsSync;
  try {
    fs.statfsSync = () => ({ bavail: 0, bsize: 4096 });
    await assert.rejects(f.recovery.run(f.db), /Insufficient free space/);
  } finally { fs.statfsSync = originalStat; }
  await original(f);

});

test('BackupManager stages verified input without touching live data, then restores at startup', async t => {
  const f = await fixture(t);
  f.recovery.removeRequest();
  const folder = path.join(f.root, 'input'); fs.mkdirSync(folder);
  const json = BSON.EJSON.stringify([{ _id: new ObjectId(), sku: 'from-backup', at: new Date('2026-01-01') }], { relaxed: false });
  fs.writeFileSync(path.join(folder, 'sales.json.gz'), require('zlib').gzipSync(json));
  fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({ version: '2.0', format: 'ejson', collections: [{ name: 'sales', documents: 1, hash: require('crypto').createHash('sha256').update(json).digest('hex') }] }));
  const BackupManager = require('../../src/backup-manager');
  const manager = new BackupManager({ userDataPath: f.root, dbName: f.database, getMongoUri: () => { throw new Error('No live DB access during staging'); } });
  manager.grantRestorePath(folder);
  const result = await manager.restoreBackup(folder, { dropExisting: true });
  assert.equal(result.success, true, result.error);
  assert.equal(result.pendingRestart, true);
  await original(f);
  // The removable backup can disappear after staging: startup uses verified input.
  fs.rmSync(folder, { recursive: true });
  const next = new BackupManager({ userDataPath: f.root, dbName: f.database, getMongoUri: () => mongo.getUri() });
  assert.deepEqual(await next.recoverPendingRestore(), { restored: true });
  const restored = await f.db.collection('sales').findOne({});
  assert.equal(restored.sku, 'from-backup');
  assert.ok(restored._id instanceof ObjectId);
  assert.ok(restored.at instanceof Date);
});
test('corrupt pending input fails before snapshot or database changes', async t => {
  const f = await fixture(t);
  const envelope = JSON.parse(fs.readFileSync(f.recovery.pending, 'utf8'));
  envelope.data += ' ';
  fs.writeFileSync(f.recovery.pending, JSON.stringify(envelope));
  await assert.rejects(f.recovery.run(f.db), /checksum mismatch/);
  await original(f);
  assert.equal(await f.db.collection(RestoreRecovery.JOURNAL_COLLECTION).findOne({_id:'journal'}), null);
});


test('durable commit survives SIGKILL before request deletion without rollback or replay', async t => {
  const f = await fixture(t);
  await crash(f, 'mark:committed');
  assert.deepEqual(await f.recovery.run(f.db), { skipped: true });
  assert.equal((await f.db.collection('sales').findOne({})).sku, 'replacement');
  assert.equal(await f.db.collection('introduced').countDocuments(), 1);
});
test('prepared recovery does not need the pending file and refuses connected operation', async t => {
  const f = await fixture(t);
  await crash(f, 'insert');
  f.recovery.removeRequest();
  await assert.rejects(f.recovery.run(f.db, { allowRestore: false }), /isolated local database/);
  assert.deepEqual(await f.recovery.run(f.db), { recovered: true });
  await original(f);
});
test('business backups exclude local rollback images and staged backups cannot overwrite the journal', async t => {
  const f = await fixture(t);
  await f.recovery.run(f.db);
  const BackupManager = require('../../src/backup-manager');
  const m = new BackupManager({userDataPath:f.root,dbName:f.database,getMongoUri:()=>mongo.getUri()});
  const backup = await m._dumpDatabase(path.join(f.root, 'export'));
  assert.equal(backup.collections.some(c => c.name === RestoreRecovery.JOURNAL_COLLECTION), false);
  assert.throws(() => f.recovery.stage([{name:RestoreRecovery.JOURNAL_COLLECTION,docs:[]}],true), /Invalid restore collection/);
});
