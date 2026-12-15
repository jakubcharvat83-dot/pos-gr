'use strict';

// Startup-only restore. MongoDB's journal is the durability authority on every
// platform; no Windows directory-fsync assumption or policy exception is needed.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { BSON } = require('mongodb');
const EJSON = BSON.EJSON;
const writeConcern = { w: 1, j: true };
const hash = (data) => crypto.createHash('sha256').update(data).digest('hex');
const JOURNAL_COLLECTION = '_posnic_restore_recovery';
const CHUNK_BYTES = 4 * 1024 * 1024;

class RestoreRecovery {
  constructor(root, dbName) {
    this.root = root;
    this.dbName = dbName;
    this.pending = path.join(root, 'restore-pending.json');
  }

  checkSpace(bytes) {
    const free = fs.statfsSync(this.root);
    if (free.bavail * free.bsize < bytes * 2 + 16 * 1024 * 1024)
      throw new Error('Insufficient free space for safe restore');
  }

  stage(collections, dropExisting) {
    if (fs.existsSync(this.pending)) throw new Error('A restore is already pending; restart first');
    this.validate(collections);
    const data = EJSON.stringify({ version: 1, requestId: crypto.randomUUID(), dbName: this.dbName, dropExisting: !!dropExisting, collections }, { relaxed: false });
    const envelope = JSON.stringify({ data, sha256: hash(data) });
    this.checkSpace(Buffer.byteLength(envelope));
    const temp = this.pending + '.tmp';
    const fd = fs.openSync(temp, 'w', 0o600);
    try { fs.writeFileSync(fd, envelope); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, this.pending);
    // Losing this request on a power failure is harmless: before the journal is
    // prepared no database mutation occurs; afterwards rollback needs no file.
  }

  readRequest() {
    const envelope = JSON.parse(fs.readFileSync(this.pending, 'utf8'));
    if (typeof envelope.data !== 'string' || envelope.sha256 !== hash(envelope.data))
      throw new Error('Pending restore checksum mismatch; keep the profile and contact support');
    const request = EJSON.parse(envelope.data, { relaxed: false });
    if (Number(request.version) !== 1 || request.dbName !== this.dbName || typeof request.dropExisting !== 'boolean')
      throw new Error('Invalid pending restore; keep the profile and contact support');
    this.validate(request.collections);
    return { ...request, sha256: envelope.sha256 };
  }

  validate(collections) {
    if (!Array.isArray(collections)) throw new Error('Invalid restore image');
    const names = new Set();
    for (const c of collections) {
      if (!c || typeof c.name !== 'string' || !c.name || /[\\/\0]/.test(c.name) ||
          c.name.startsWith('system.') || c.name === JOURNAL_COLLECTION || names.has(c.name) || !Array.isArray(c.docs) ||
          c.docs.some(d => !d || typeof d !== 'object' || Array.isArray(d)))
        throw new Error('Invalid restore collection');
      names.add(c.name);
    }
  }

  async drop(db, name) {
    try { await db.collection(name).drop({ writeConcern }); }
    catch (error) { if (error.code !== 26) throw error; }
  }

  async insert(db, c) {
    for (let i = 0; i < c.docs.length; i += 500)
      await db.collection(c.name).insertMany(c.docs.slice(i, i + 500), { ordered: true, writeConcern });
  }

  async mark(db, journal) {
    await db.collection(JOURNAL_COLLECTION).replaceOne({ _id: 'journal' },
      { _id: 'journal', version: 1, dbName: this.dbName, ...journal }, { upsert: true, writeConcern });
  }

  removeRequest() {
    if (fs.existsSync(this.pending)) fs.unlinkSync(this.pending);
    // The durable terminal journal prevents replay even if an old directory
    // entry reappears after power loss. Deletion is only housekeeping.
  }

  async rollback(db, journal) {
    const chunks = await db.collection(JOURNAL_COLLECTION).find({ kind: 'snapshot' }).sort({ part: 1 }).toArray();
    if (chunks.length !== journal.parts || chunks.some((c, i) => c.part !== i || !c.bytes?.buffer))
      throw new Error('Restore rollback image is damaged; keep the profile and contact support');
    const raw = Buffer.concat(chunks.map(c => Buffer.from(c.bytes.buffer)));
    if (hash(raw) !== journal.snapshotHash)
      throw new Error('Restore rollback image is damaged; keep the profile and contact support');
    const image = EJSON.parse(raw.toString('utf8'), { relaxed: false });
    this.validate(image.collections);
    const names = new Set(image.collections.map(c => c.name));
    for (const c of await db.listCollections({}, { nameOnly: false }).toArray()) {
      if (!c.name.startsWith('system.') && c.name !== JOURNAL_COLLECTION && !names.has(c.name)) await this.drop(db, c.name);
    }
    for (const c of image.collections) {
      await this.drop(db, c.name);
      await db.createCollection(c.name, { ...c.options, writeConcern });
      await this.insert(db, c);
      const indexes = (c.indexes || []).filter(i => i.name !== '_id_').map(({ v, ns, ...i }) => i);
      if (indexes.length) await db.collection(c.name).createIndexes(indexes, { writeConcern });
    }
    await this.mark(db, { ...journal, phase: 'recovered' });
    this.removeRequest();
    return { recovered: true };
  }

  async run(db, { allowRestore = true } = {}) {
    if (fs.existsSync(path.join(this.root, 'restore-journal.json')))
      throw new Error('Legacy restore journal requires recovery with its matching version; keep the profile intact');
    const ledger = db.collection(JOURNAL_COLLECTION);
    const journal = await ledger.findOne({ _id: 'journal' });
    if (journal && (journal.version !== 1 || journal.dbName !== this.dbName ||
        !['preparing', 'prepared', 'committed', 'recovered'].includes(journal.phase)))
      throw new Error('Invalid restore journal; keep the profile and contact support');
    const pending = fs.existsSync(this.pending);
    if ((pending || journal?.phase === 'prepared') && !allowRestore)
      throw new Error('Restore requires an isolated local database disconnected from Cloud');
    if (journal?.phase === 'prepared') return this.rollback(db, journal);
    if (!pending) return { skipped: true };
    const request = this.readRequest();
    if (journal && ['committed', 'recovered'].includes(journal.phase) && journal.requestHash === request.sha256) {
      this.removeRequest();
      return { skipped: true };
    }
    const collections = [];
    for (const c of await db.listCollections({}, { nameOnly: false }).toArray()) {
      if (c.name.startsWith('system.') || c.name === JOURNAL_COLLECTION) continue;
      if (c.type !== 'collection' || c.options?.timeseries)
        throw new Error('Safe restore does not support views or time-series collections');
      collections.push({ name: c.name, options: c.options || {},
        indexes: await db.collection(c.name).indexes(), docs: await db.collection(c.name).find({}).toArray() });
    }
    const raw = Buffer.from(EJSON.stringify({ collections }, { relaxed: false }));
    this.checkSpace(raw.length);
    const state = { phase: 'preparing', requestHash: request.sha256, snapshotHash: hash(raw), parts: Math.ceil(raw.length / CHUNK_BYTES) };
    await this.mark(db, state);
    await ledger.deleteMany({ kind: 'snapshot' }, { writeConcern });
    for (let part = 0; part < state.parts; part++)
      await ledger.insertOne({ kind: 'snapshot', part, bytes: new BSON.Binary(raw.subarray(part * CHUNK_BYTES, (part + 1) * CHUNK_BYTES)) }, { writeConcern });
    state.phase = 'prepared';
    await this.mark(db, state);
    try {
      for (const c of request.collections) {
        if (request.dropExisting) {
          await this.drop(db, c.name);
          const original = collections.find(old => old.name === c.name);
          await db.createCollection(c.name, { ...(original?.options || {}), writeConcern });
        }
        await this.insert(db, c);
        if (request.dropExisting) {
          const original = collections.find(old => old.name === c.name);
          const indexes = (original?.indexes || []).filter(i => i.name !== '_id_').map(({ v, ns, ...i }) => i);
          if (indexes.length) await db.collection(c.name).createIndexes(indexes, { writeConcern });
        }
      }
      await this.mark(db, { ...state, phase: 'committed' });
    } catch (error) {
      await this.rollback(db, { ...state, version: 1, dbName: this.dbName });
      throw new Error('Restore failed; original database recovered: ' + error.message);
    }
    this.removeRequest();
    return { restored: true };
  }
}
RestoreRecovery.JOURNAL_COLLECTION = JOURNAL_COLLECTION;
module.exports = RestoreRecovery;
