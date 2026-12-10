/**
 * Persistent plugin storage backend using expo-sqlite sync API.
 * Matches LNReader's synchronous @libs/storage contract while persisting across restarts.
 * Namespaced by pluginId; plugins cannot access other plugins' rows.
 *
 * NOTE: Keep the expo-sqlite reference as a literal require('expo-sqlite') so Metro can
 * statically resolve/bundle it for Android. Load lazily so Node ESM tests that inject a
 * fake backend (and never call getDb()) don't evaluate the require.
 */

let db;
let sqliteLoadAttempted = false;
let openDatabaseSyncFn = null;

function getOpenDatabaseSync() {
  if (sqliteLoadAttempted) return openDatabaseSyncFn;
  sqliteLoadAttempted = true;
  try {
    // Metro needs the literal `require('expo-sqlite')` call to resolve/bundle the module.
    // Node ESM test runs have no `require`; they inject a fake backend and never hit this path.
    // eslint-disable-next-line global-require
    const mod = typeof require === 'function' ? require('expo-sqlite') : null;
    openDatabaseSyncFn = mod?.openDatabaseSync ?? null;
  } catch {
    openDatabaseSyncFn = null;
  }
  return openDatabaseSyncFn;
}

function getDb() {
  if (db) return db;
  const openDatabaseSync = getOpenDatabaseSync();
  if (typeof openDatabaseSync !== 'function') {
    throw new Error('expo-sqlite openDatabaseSync is unavailable');
  }
  db = openDatabaseSync('plugin-storage.db');
  db.execSync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS plugin_storage (
      pluginId TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      expires INTEGER,
      PRIMARY KEY (pluginId, key)
    );
    CREATE INDEX IF NOT EXISTS idx_plugin_storage_plugin ON plugin_storage(pluginId);
  `);
  return db;
}

const safeJsonParse = (raw) => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

export function createPluginStorageBackend(pluginId) {
  const now = () => Date.now();
  return {
    get(key, raw) {
      const row = getDb().getFirstSync(
        'SELECT value, createdAt, expires FROM plugin_storage WHERE pluginId = ? AND key = ?',
        [pluginId, key],
      );
      if (!row) return undefined;
      if (row.expires != null && now() > row.expires) {
        getDb().runSync('DELETE FROM plugin_storage WHERE pluginId = ? AND key = ?', [pluginId, key]);
        return undefined;
      }
      const value = safeJsonParse(row.value);
      const item = { created: new Date(row.createdAt), value, expires: row.expires ?? undefined };
      return raw ? item : item.value;
    },
    set(key, value, expires) {
      const expiresMs = expires instanceof Date ? expires.getTime() : (expires ?? null);
      const createdAt = now();
      getDb().runSync(
        `INSERT INTO plugin_storage (pluginId, key, value, createdAt, expires)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(pluginId, key) DO UPDATE SET value=excluded.value, createdAt=excluded.createdAt, expires=excluded.expires`,
        [pluginId, key, JSON.stringify(value ?? null), createdAt, expiresMs],
      );
    },
    delete(key) {
      getDb().runSync('DELETE FROM plugin_storage WHERE pluginId = ? AND key = ?', [pluginId, key]);
    },
    clearAll() {
      getDb().runSync('DELETE FROM plugin_storage WHERE pluginId = ?', [pluginId]);
    },
    getAllKeys() {
      const rows = getDb().getAllSync('SELECT key FROM plugin_storage WHERE pluginId = ?', [pluginId]);
      return rows.map((r) => r.key);
    },
  };
}
