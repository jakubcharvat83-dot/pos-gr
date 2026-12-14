'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { build } = require('../package.json');

test('each Windows portable launch owns its extraction directory', () => {
  // app-builder-lib 26.15.3 sets UNPACK_DIR_NAME for strings and falsy
  // values (including false). The resulting directory is shared by every
  // launch of that build. A second launcher removes the running API before
  // Electron can reject the duplicate, breaking the lazy prelogin import.
  // true leaves the NSIS template on the per-process $PLUGINSDIR path.
  assert.equal(build.portable.unpackDirName, true);
});
