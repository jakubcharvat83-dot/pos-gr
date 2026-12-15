'use strict';

// Runs only at startup, before the API, sync and other database writers start.
// A durable rollback image precedes every database mutation. Recovery is itself
// restartable: retain the journal until all old collections and indexes exist.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { BSON } = require('mongodb');
const EJSON = BSON.EJSON;
const writeConcern = { w: 1, j: true };
const hash = (data) => crypto.createHash('sha256').update(data).digest('hex');

class RestoreRecovery {
  constructor(root, dbName) {
    this.root = root;
    this.dbName = dbName;
    this.pending = path.join(root, 'restore-pending.json');
    this.journal = path.join(root, 'restore-journal.json');
    this.snapshot = path.join(root, 'restore-snapshot.json');
  }

  syncDirectory() {
    // Do not silently downgrade durability on platforms/filesystems that cannot
    // flush directory entries. Such a restore must remain blocked, before drop.
    const fd = fs.openSync(this.root, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }

  write(file, value) {
    const data = EJSON.stringify(value, { relaxed: false });
    const free = fs.statfsSync(this.root);
    if (free.bavail * free.bsize < Buffer.byteLength(data) * 2 + 16 * 1024 * 1024)
      throw new Error('Insufficient free space for safe restore');
    const temp = file + '.tmp';
    const fd = fs.openSync(temp, 'w', 0o600);
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
    this.syncDirectory();
    return hash(data);
  }

  read(file) { return EJSON.parse(fs.readFileSync(file, 'utf8'), { relaxed: false }); }

  remove(file) {
    if (fs.existsSync(file)) { fs.unlinkSync(file); this.syncDirectory(); }
  }

  stage(collections, dropExisting) {
    if (fs.existsSync(this.pending) || fs.existsSync(this.journal))
      throw new Error('A restore is already pending; restart to recover it first');
    this.validate(collections);
    const data = EJSON.stringify({ version: 1, dbName: this.dbName, dropExisting: !!dropExisting, collections }, { relaxed: false });
    try { this.write(this.pending, { data, sha256: hash(data) }); }
    catch (error) {
      // A reported staging failure must not become an unexpected later restore.
      if (fs.existsSync(this.pending)) fs.unlinkSync(this.pending);
      throw error;
    }
  }

  validate(collections) {
    if (!Array.isArray(collections)) throw new Error('Invalid restore image');
    const names = new Set();
    for (const c of collections) {
      if (!c || typeof c.name !== 'string' || !c.name || /[\\/\0]/.test(c.name) ||
          c.name.startsWith('system.') || names.has(c.name) || !Array.isArray(c.docs) ||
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

  async rollback(db) {
    if (!fs.existsSync(this.journal)) return false;
    const journal = this.read(this.journal);
    const raw = fs.readFileSync(this.snapshot, 'utf8');
    if (Number(journal.version) !== 1 || journal.dbName !== this.dbName || journal.sha256 !== hash(raw))
      throw new Error('Restore rollback image is damaged; keep the profile and contact support');
    const image = EJSON.parse(raw, { relaxed: false });
    this.validate(image.collections);
    const names = new Set(image.collections.map(c => c.name));
    // Remove collections introduced by the interrupted restore, too.
    for (const c of await db.listCollections({}, { nameOnly: false }).toArray()) {
      if (!c.name.startsWith('system.') && !names.has(c.name)) await this.drop(db, c.name);
    }
    for (const c of image.collections) {
      await this.drop(db, c.name);
      await db.createCollection(c.name, { ...c.options, writeConcern });
      await this.insert(db, c);
      const indexes = (c.indexes || []).filter(i => i.name !== '_id_').map(({ v, ns, ...i }) => i);
      if (indexes.length) await db.collection(c.name).createIndexes(indexes, { writeConcern });
    }
    // Remove the request FIRST: a crash here must never replay the failed restore.
    this.remove(this.pending);
    this.remove(this.journal);
    // Keep the last snapshot for support; it is replaced only before a new journal.
    return true;
  }

  async run(db) {
    if (await this.rollback(db)) return { recovered: true };
    if (!fs.existsSync(this.pending)) return { skipped: true };
    const envelope = this.read(this.pending);
    if (typeof envelope.data !== 'string' || envelope.sha256 !== hash(envelope.data))
      throw new Error('Pending restore checksum mismatch; keep the profile and contact support');
    const request = EJSON.parse(envelope.data, { relaxed: false });
    if (Number(request.version) !== 1 || request.dbName !== this.dbName || typeof request.dropExisting !== 'boolean')
      throw new Error('Invalid pending restore; keep the profile and contact support');
    this.validate(request.collections);
    const collections = [];
    for (const c of await db.listCollections({}, { nameOnly: false }).toArray()) {
      if (c.name.startsWith('system.')) continue;
      if (c.type !== 'collection' || c.options?.timeseries)
        throw new Error('Safe restore does not support views or time-series collections');
      collections.push({ name: c.name, options: c.options || {},
        indexes: await db.collection(c.name).indexes(),
        docs: await db.collection(c.name).find({}).toArray() });
    }
    const sha256 = this.write(this.snapshot, { collections });
    this.write(this.journal, { version: 1, dbName: this.dbName, sha256 });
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
      this.remove(this.pending);
      this.remove(this.journal);
      return { restored: true };
    } catch (error) {
      await this.rollback(db);
      throw new Error('Restore failed; original database recovered: ' + error.message);
    }
  }
}
module.exports = RestoreRecovery;
