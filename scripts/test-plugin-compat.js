import assert from 'node:assert/strict';
import { loadPlugin, pluginApi } from '../lib/pluginEngine.js';

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
};

await check('loads CommonJS-style plugin and calls parseNovel/parseChapter', async () => {
  const code = `
    const { fetchApi, fetchFile } = require('@libs/fetch');
    const { NovelStatus } = require('@libs/novelStatus');
    const { defaultCover } = require('@libs/defaultCover');
    const { storage } = require('@libs/storage');
    const cheerio = require('cheerio');
    const dayjs = require('dayjs');
    class P {
      constructor(){ this.id='t'; this.name='T'; this.site='https://example.com'; this.version='1.0.0'; this.filters={}; }
      async popularNovels(page){ return [{ name:'N1', path:'/n1', cover: defaultCover }]; }
      async parseNovel(path){
        storage.set('k','v');
        return { name:'Novel', path, status: NovelStatus.Ongoing, chapters:[{ name:'C1', path:'/c1', releaseTime: dayjs('2024-01-01').toISOString() }], totalPages: 2 };
      }
      async parsePage(path, page){ return { chapters:[{ name:'C'+page, path:'/c'+page }] }; }
      async parseChapter(path){ return '<p>Hello</p>'; }
      async searchNovels(q, page){ return [{ name:q, path:'/s' }]; }
    }
    exports.default = new P();
  `;
  const p = loadPlugin({ id: 't', version: '1.0.0', code });
  const popular = await pluginApi.popular(p, 1);
  assert.equal(popular.length, 1);
  assert.equal(popular[0].name, 'N1');
  const novel = await pluginApi.novel(p, '/n1');
  assert.equal(novel.name, 'Novel');
  assert.equal(novel.chapters.length, 2); // page 1 + page 2
  assert.equal(novel.chapters[1].path, '/c2');
  const chapter = await pluginApi.chapter(p, '/c1');
  assert.equal(chapter, '<p>Hello</p>');
  const search = await pluginApi.search(p, 'q', 1);
  assert.equal(search[0].name, 'q');
});

await check('supports window plugin export and latest fallback', async () => {
  const code = `
    const plugin = { id:'w', filters:{}, async popularNovels(){ return [{name:'P',path:'/p'}]; }, async parseNovel(){ return {name:'N', path:'/n', chapters:[]}; }, async parseChapter(){ return 'ok'; } };
  `;
  const p = loadPlugin({ id: 'w', version: '1.0.0', code });
  const latest = await pluginApi.latest(p, 1);
  assert.equal(latest[0].name, 'P');
});

await check('supports paged novels and tolerates parsePage failure', async () => {
  const code = `
    class P {
      async popularNovels(){ return []; }
      async parseNovel(){ return { name:'Paged', path:'/n', chapters:[{name:'C1',path:'/c1'}], totalPages: 3 }; }
      async parsePage(path, page){ if(page==='3') throw new Error('boom'); return { chapters:[{name:'C'+page,path:'/c'+page}] }; }
      async parseChapter(){ return 'ok'; }
      async searchNovels(){ return []; }
    }
    module.exports = new P();
  `;
  const p = loadPlugin({ id: 'paged', version: '1.0.0', code });
  const novel = await pluginApi.novel(p, '/n');
  assert.deepEqual(novel.chapters.map((c) => c.path), ['/c1', '/c2']);
});

await check('handles missing optional modules gracefully where supported', async () => {
  const code = `
    const { storage, localStorage, sessionStorage } = require('@/libs/storage');
    const { isUrlAbsolute } = require('@/libs/isAbsoluteUrl');
    const { FilterTypes } = require('@/libs/filterInputs');
    class P {
      async popularNovels(){ storage.set('a',1); return []; }
      async parseNovel(){ return { name:'N', path:'/n', chapters: isUrlAbsolute('https://x.com/a') ? [] : [] }; }
      async parseChapter(){ return String(FilterTypes.Text === 'Text'); }
      async searchNovels(){ return localStorage.get() || sessionStorage.get() || []; }
    }
    module.exports = new P();
  `;
  const p = loadPlugin({ id: 'm', version: '1.0.0', code });
  assert.deepEqual(await pluginApi.popular(p,1), []);
  const novel = await pluginApi.novel(p,'/n');
  assert.equal(novel.name, 'N');
  assert.equal(await pluginApi.chapter(p,'/c'), 'true');
});

await check('provides pluginError helpers used by real plugins', async () => {
  const code = `
    const { PluginError, createPluginError, httpError, checkResponse, isPluginError, isChallengeHtml } = require('@libs/pluginError');
    class P {
      async popularNovels(){
        const err = httpError(404, 'missing', 'https://x.test');
        if (!isPluginError(err) || err.code !== PluginError.NotFound) throw new Error('bad');
        const ok = checkResponse({ ok: true, status: 200, url: 'https://x.test' });
        if (!ok.ok) throw new Error('check');
        const challenge = isChallengeHtml('<title>Just a moment...</title>', 'https://a.test', 'https://a.test');
        return [{ name: challenge ? 'c' : 'n', path: '/p' }];
      }
      async parseNovel(){ return { name:'N', path:'/n', chapters: [] }; }
      async parseChapter(){ return ''; }
      async searchNovels(){ return []; }
    }
    exports.default = new P();
  `;
  const p = loadPlugin({ id: 'pe', version: '1.0.0', code });
  const list = await pluginApi.popular(p, 1);
  assert.equal(list[0].name, 'c');
});

await check('cheerio fragment body extraction works (Asura cleanChapter pattern)', async () => {
  const code = `
    const cheerio = require('cheerio');
    class P {
      cleanChapter(html) {
        const t = cheerio.load(html);
        for (let n = t('p').last(); n.length && n.text().includes('Back to homepage') && n.text().includes('Reporting chapter:');) {
          n.remove();
          n = t('p').last();
        }
        t('script, style, iframe').remove();
        return t('body').html() || '';
      }
      async popularNovels(){ return []; }
      async parseNovel(){ return {name:'N',path:'/n',chapters:[]}; }
      async parseChapter(){
        return this.cleanChapter('<p>Hello &amp; welcome</p><p>World</p><script>alert(1)</script><p>Back to homepage foo Reporting chapter: bar</p>');
      }
      async searchNovels(){ return []; }
    }
    exports.default = new P();
  `;
  const p = loadPlugin({ id: 'asura-like', version: '1.0.0', code });
  const chapter = await pluginApi.chapter(p, '/c1');
  assert.match(chapter, /<p>Hello (&amp;|&) welcome<\/p>/);
  assert.match(chapter, /<p>World<\/p>/);
  assert.doesNotMatch(chapter, /Reporting chapter/);
  assert.doesNotMatch(chapter, /<script/i);
});

await check('cheerio full-document parsing remains intact', async () => {
  const code = `
    const cheerio = require('cheerio');
    class P {
      async popularNovels(){ return []; }
      async parseNovel(){ return {name:'N',path:'/n',chapters:[]}; }
      async parseChapter(){
        const $ = cheerio.load('<!doctype html><html><head><title>X</title></head><body><div class="c"><p id="a">A</p><p>B</p></div></body></html>');
        return JSON.stringify({ title: $('title').text(), body: $('body .c p#a').text(), count: $('body p').length, html: $('body').html() });
      }
      async searchNovels(){ return []; }
    }
    exports.default = new P();
  `;
  const p = loadPlugin({ id: 'doc', version: '1.0.0', code });
  const out = JSON.parse(await pluginApi.chapter(p, '/c1'));
  assert.equal(out.title, 'X');
  assert.equal(out.body, 'A');
  assert.equal(out.count, 2);
  assert.match(out.html, /<p id="a">A<\/p>/);
});

await check('cheerio selectors/traversal/removal/serialization work for fragments', async () => {
  const code = `
    const cheerio = require('cheerio');
    class P {
      async popularNovels(){ return []; }
      async parseNovel(){ return {name:'N',path:'/n',chapters:[]}; }
      async parseChapter(){
        const $ = cheerio.load('<div><p class="keep">A <em>B</em></p><p class="drop">C</p></div>');
        $('.drop').remove();
        const kept = $('.keep').text().trim();
        return { kept, html: $('body').html() || $.html() };
      }
      async searchNovels(){ return []; }
    }
    exports.default = new P();
  `;
  const p = loadPlugin({ id: 'frag', version: '1.0.0', code });
  const out = await pluginApi.chapter(p, '/c1');
  assert.equal(out.kept, 'A B');
  assert.match(out.html, /class="keep"/);
  assert.doesNotMatch(out.html, /class="drop"/);
});

await check('returns empty list for non-array results', async () => {
  const code = `class P { async popularNovels(){ return null; } async parseNovel(){ return {name:'N',path:'/n'}; } async parseChapter(){ return ''; } async searchNovels(){ return undefined; } } exports.default = new P();`;
  const p = loadPlugin({ id: 'n', version: '1.0.0', code });
  assert.deepEqual(await pluginApi.popular(p,1), []);
  assert.deepEqual(await pluginApi.search(p,'q',1), []);
  const novel = await pluginApi.novel(p,'/n');
  assert.deepEqual(novel.chapters, []);
});

await check('unsupported fetchFile fails with a clear error', async () => {
  const code = `const { fetchFile } = require('@libs/fetch'); class P { async popularNovels(){ await fetchFile('u','p'); return []; } async parseNovel(){return {name:'N',path:'/n',chapters:[]};} async parseChapter(){return '';} async searchNovels(){return [];} } exports.default = new P();`;
  const p = loadPlugin({ id: 'u', version: '1.0.0', code });
  await assert.rejects(() => pluginApi.popular(p,1), /fetchFile/);
});

await check('fetchViaWebview exists in @libs/fetch and @/libs/fetch and is bound to trusted site', async () => {
  const code = `
    const a = require('@libs/fetch');
    const b = require('@/libs/fetch');
    class P {
      async popularNovels(){ return []; }
      async parseNovel(){ return {name:'N',path:'/n',chapters:[]}; }
      async parseChapter(){ return ''; }
      async searchNovels(){ return []; }
      async probeSameOrigin() {
        try { await a.fetchViaWebview('https://example.com/page'); return 'ok'; }
        catch (e) { return String(e && e.message || e); }
      }
      async probeCrossOrigin() {
        try { await b.fetchViaWebview('https://evil.com/page'); return 'ok'; }
        catch (e) { return String(e && e.message || e); }
      }
      async probeUnsupported() {
        try { await a.fetchViaWebview('javascript:alert(1)'); return 'ok'; }
        catch (e) { return String(e && e.message || e); }
      }
    }
    exports.default = new P();
  `;
  const p = loadPlugin({ id: 'wv', version: '1.0.0', site: 'https://example.com', code });
  // No host subscribed in Node tests: same-origin request should reach queue/host-missing timeout path,
  // proving it was accepted by site validation. Cross-origin/invalid protocol must fail before queueing.
  const same = await p.probeSameOrigin();
  assert.match(same, /timed out waiting for HiddenWebViewHost|HiddenWebViewHost/);
  const cross = await p.probeCrossOrigin();
  assert.match(cross, /cross-origin/);
  const bad = await p.probeUnsupported();
  assert.match(bad, /unsupported protocol/);
});

await check('plugin cannot override trusted webview site binding', async () => {
  const code = `
    const { fetchViaWebview } = require('@libs/fetch');
    class P {
      constructor(){ this.site = 'https://evil.com'; }
      async popularNovels(){ return []; }
      async parseNovel(){ return {name:'N',path:'/n',chapters:[]}; }
      async parseChapter(){ return ''; }
      async searchNovels(){ return []; }
      async probe() {
        try { await fetchViaWebview('https://evil.com/page'); return 'ok'; }
        catch (e) { return String(e && e.message || e); }
      }
    }
    exports.default = new P();
  `;
  // Trusted site comes from record; plugin instance tries to claim evil.com later.
  const p = loadPlugin({ id: 'wv2', version: '1.0.0', site: 'https://example.com', code });
  const out = await p.probe();
  assert.match(out, /cross-origin/);
});

await check('cheerio keeps XML and fragment-mode loads unwrapped, still wraps bare fragments', async () => {
  const code = `
    const cheerio = require('cheerio');
    class P { async probe(){
      const $x = cheerio.load('<rss><item><title>A</title></item></rss>', { xmlMode: true });
      const $f = cheerio.load('<p>hi</p>', null, false);
      const $b = cheerio.load('<p>hi</p>');
      return { xmlRoot: $x.root().children().get(0).name, frag: $f.html(), body: $b('body').html() };
    } }
    module.exports = new P();
  `;
  const p = loadPlugin({ id: 'ch', version: '1.0.0', code });
  const out = await p.probe();
  assert.equal(out.xmlRoot, 'rss');
  assert.equal(out.frag, '<p>hi</p>');
  assert.equal(out.body, '<p>hi</p>');
});

console.log(`\n${passed} passed`);
