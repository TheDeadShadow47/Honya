import assert from 'node:assert/strict';
import { loadPlugin, pluginApi, setPluginStorageBackendFactory, unloadPlugin } from '../lib/pluginEngine.js';

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
};

// Fake persistent backend to validate persistence + namespacing without Expo native modules.
const stores = new Map();
const backendFactory = (pluginId) => {
  if (!stores.has(pluginId)) stores.set(pluginId, new Map());
  const db = stores.get(pluginId);
  return {
    get(key, raw) {
      const item = db.get(key);
      if (!item) return undefined;
      if (item.expires && Date.now() > item.expires) { db.delete(key); return undefined; }
      return raw ? item : item.value;
    },
    set(key, value, expires) {
      db.set(key, { created: new Date(), value, expires: expires instanceof Date ? expires.getTime() : expires });
    },
    delete(key) { db.delete(key); },
    clearAll() { db.clear(); },
    getAllKeys() { return [...db.keys()]; },
  };
};

setPluginStorageBackendFactory(backendFactory);

await check('persists storage values across plugin reloads via backend', async () => {
  const code = `
    const { storage } = require('@libs/storage');
    class P {
      async popularNovels(){ const n = Number(storage.get('n') || 0); storage.set('n', n + 1); return [{name:String(n+1), path:'/p'}]; }
      async parseNovel(){ return { name:'N', path:'/n', chapters: [] }; }
      async parseChapter(){ return ''; }
      async searchNovels(){ return []; }
    }
    module.exports = new P();
  `;
  const p1 = loadPlugin({ id: 'persist', version: '1.0.0', code });
  assert.equal((await pluginApi.popular(p1, 1))[0].name, '1');
  unloadPlugin('persist');
  const p2 = loadPlugin({ id: 'persist', version: '1.0.0', code });
  assert.equal((await pluginApi.popular(p2, 1))[0].name, '2');
});

await check('storage is namespaced by plugin id', async () => {
  const code = `
    const { storage } = require('@libs/storage');
    class P {
      async popularNovels(){ storage.set('k', this.id); return []; }
      async parseNovel(){ return { name:'N', path:'/n', chapters: [] }; }
      async parseChapter(){ return ''; }
      async searchNovels(){ return []; }
    }
    module.exports = new P();
  `;
  const a = loadPlugin({ id: 'a', version: '1.0.0', code: code.replace('this.id', "'a'") });
  const b = loadPlugin({ id: 'b', version: '1.0.0', code: code.replace('this.id', "'b'") });
  await pluginApi.popular(a, 1);
  await pluginApi.popular(b, 1);
  assert.equal(stores.get('a').get('k').value, 'a');
  assert.equal(stores.get('b').get('k').value, 'b');
});

await check('imageRequestInit gets default UA when missing', async () => {
  const code = `class P { async popularNovels(){ return []; } async parseNovel(){ return {name:'N',path:'/n',chapters:[]}; } async parseChapter(){ return ''; } async searchNovels(){ return []; } } module.exports = new P();`;
  const p = loadPlugin({ id: 'img', version: '1.0.0', code });
  assert.equal(typeof p.imageRequestInit?.headers?.['User-Agent'], 'string');
});

await check('imageRequestInit preserves referer and adds UA', async () => {
  const code = `class P { constructor(){ this.imageRequestInit = { headers: { Referer: 'https://example.com/' } }; } async popularNovels(){ return []; } async parseNovel(){ return {name:'N',path:'/n',chapters:[]}; } async parseChapter(){ return ''; } async searchNovels(){ return []; } } module.exports = new P();`;
  const p = loadPlugin({ id: 'img2', version: '1.0.0', code });
  assert.equal(p.imageRequestInit.headers.Referer, 'https://example.com/');
  assert.ok(p.imageRequestInit.headers['User-Agent'] || p.imageRequestInit.headers['user-agent']);
});

console.log(`\n${passed} passed`);
