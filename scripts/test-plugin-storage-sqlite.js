// Runs the real lib/pluginStorage.js SQL against node's built-in SQLite via a sync expo-sqlite stand-in.
// pluginStorage resolves `require('expo-sqlite')` lazily; a global `require` is the test seam.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const d = new DatabaseSync(':memory:');
globalThis.require = (name) => {
  assert.equal(name, 'expo-sqlite');
  return {
    openDatabaseSync: () => ({
      execSync: (sql) => d.exec(sql),
      runSync: (sql, params = []) => d.prepare(sql).run(...params),
      getFirstSync: (sql, params = []) => d.prepare(sql).get(...params) ?? null,
      getAllSync: (sql, params = []) => d.prepare(sql).all(...params),
    }),
  };
};

const { createPluginStorageBackend } = await import('../lib/pluginStorage.js');

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
};

check('set/get round-trips JSON values and overwrites on conflict', () => {
  const s = createPluginStorageBackend('p1');
  s.set('k', { a: [1, 2] });
  assert.deepEqual(s.get('k'), { a: [1, 2] });
  s.set('k', 'v2');
  assert.equal(s.get('k'), 'v2');
  assert.equal(s.getAllKeys().length, 1);
  assert.equal(s.get('missing'), undefined);
});

check('raw get returns created/value/expires', () => {
  const s = createPluginStorageBackend('p1');
  s.set('r', 5, Date.now() + 60000);
  const item = s.get('r', true);
  assert.equal(item.value, 5);
  assert.ok(item.created instanceof Date);
  assert.equal(typeof item.expires, 'number');
});

check('expired rows read as undefined and are purged', () => {
  const s = createPluginStorageBackend('p1');
  s.set('old', 1, new Date(Date.now() - 1000));
  assert.equal(s.get('old'), undefined);
  assert.ok(!s.getAllKeys().includes('old'));
});

check('namespaced per plugin; delete and clearAll only touch own rows', () => {
  const a = createPluginStorageBackend('pa');
  const b = createPluginStorageBackend('pb');
  a.set('k', 'a');
  b.set('k', 'b');
  a.delete('k');
  assert.equal(a.get('k'), undefined);
  assert.equal(b.get('k'), 'b');
  b.clearAll();
  assert.deepEqual(b.getAllKeys(), []);
});

console.log(`\n${passed} passed`);
