const { MongoClient } = require('mongodb');
const RestoreRecovery = require('../../../src/restore-recovery');
(async () => {
  const [uri, root, database, phase] = process.argv.slice(2);
  const client = await MongoClient.connect(uri);
  const recovery = new RestoreRecovery(root, database);
  const stop = async label => {
    if (phase === label) {
      process.send(label);
      await new Promise(() => {});
    }
  };
  for (const method of ['write', 'drop', 'insert', 'remove']) {
    const original = recovery[method].bind(recovery);
    // write/remove are synchronous; throw-free IPC checkpoint then block via
    // Atomics to simulate a process killed immediately after the fs operation.
    if (method === 'write' || method === 'remove') {
      recovery[method] = (...args) => {
        const result = original(...args);
        const label = method + ':' + require('path').basename(args[0]);
        if (phase === label) { process.send(label); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }
        return result;
      };
    } else {
      recovery[method] = async (...args) => { const result = await original(...args); await stop(method); return result; };
    }
  }
  await recovery.run(client.db(database));
  await client.close();
  process.send('complete');
})().catch(error => { console.error(error); process.exit(1); });
