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
  for (const method of ['mark', 'drop', 'insert']) {
    const original = recovery[method].bind(recovery);
    recovery[method] = async (...args) => {
      const result = await original(...args);
      await stop(method === 'mark' ? 'mark:' + args[1].phase : method);
      return result;
    };
  }
  await recovery.run(client.db(database));
  await client.close();
  process.send('complete');
})().catch(error => { console.error(error); process.exit(1); });
