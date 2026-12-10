import assert from 'node:assert/strict';
import {
  __resetHiddenWebviewForTests,
  completeHiddenWebviewRequest,
  failHiddenWebviewRequest,
  fetchViaWebviewForSite,
  subscribeHiddenWebview,
  validateSameOriginUrl,
} from '../lib/hiddenWebview.js';

let passed = 0;
const check = async (name, fn) => {
  __resetHiddenWebviewForTests();
  await fn();
  __resetHiddenWebviewForTests();
  passed += 1;
  console.log(`ok - ${name}`);
};

await check('validates same-origin URL and normalizes it', async () => {
  assert.equal(
    validateSameOriginUrl('https://example.com/series/test/?a=1#b', 'https://example.com/base'),
    'https://example.com/series/test/?a=1#b',
  );
});

await check('rejects cross-origin URL', async () => {
  assert.throws(
    () => validateSameOriginUrl('https://evil.com/steal', 'https://example.com'),
    /cross-origin/,
  );
});

await check('rejects invalid protocol and missing site', async () => {
  assert.throws(() => validateSameOriginUrl('javascript:alert(1)', 'https://example.com'), /unsupported protocol/);
  assert.throws(() => validateSameOriginUrl('https://example.com/a', undefined), /plugin site is not configured/);
  assert.throws(() => validateSameOriginUrl('not a url', 'https://example.com'), /invalid URL/);
});

await check('queues requests FIFO and resolves when completed', async () => {
  const seen = [];
  const unsub = subscribeHiddenWebview((req) => {
    if (!req) return;
    seen.push(req.id);
    queueMicrotask(() => {
      completeHiddenWebviewRequest(req.id, {
        ok: true,
        url: req.url,
        html: `<html><body>${req.url}</body></html>`,
        title: 'ok',
      });
    });
  });

  try {
    const [r1, r2] = await Promise.all([
      fetchViaWebviewForSite('https://example.com/1', 'https://example.com'),
      fetchViaWebviewForSite('https://example.com/2', 'https://example.com'),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.url, 'https://example.com/2');
    assert.deepEqual(seen, [1, 2]);
  } finally {
    unsub();
  }
});

await check('keeps pending request until host subscribes within timeout', async () => {
  const pending = fetchViaWebviewForSite('https://example.com/pending', 'https://example.com', { timeoutMs: 100 });
  const unsub = subscribeHiddenWebview((req) => {
    if (!req) return;
    queueMicrotask(() => {
      completeHiddenWebviewRequest(req.id, { ok: true, url: req.url, html: '<html>late</html>', title: 'Late' });
    });
  });
  try {
    const res = await pending;
    assert.equal(res.title, 'Late');
  } finally {
    unsub();
  }
});

await check('times out when no host subscribes', async () => {
  await assert.rejects(
    () => fetchViaWebviewForSite('https://example.com/no-host', 'https://example.com', { timeoutMs: 20 }),
    /timed out waiting for HiddenWebViewHost/,
  );
});

await check('rejects active request on host unmount and queued requests time out', async () => {
  const unsub = subscribeHiddenWebview(() => {});
  const first = fetchViaWebviewForSite('https://example.com/first', 'https://example.com', { timeoutMs: 100 });
  const second = fetchViaWebviewForSite('https://example.com/second', 'https://example.com', { timeoutMs: 30 }).catch((e) => e);
  unsub();
  await assert.rejects(first, /HiddenWebViewHost unmounted/);
  const secondErr = await second;
  assert.match(String(secondErr?.message || secondErr), /timed out waiting for HiddenWebViewHost/);
});

await check('gives queued requests a fresh timeout budget when activated', async () => {
  let current = null;
  const unsub = subscribeHiddenWebview((req) => {
    current = req;
  });
  try {
    const first = fetchViaWebviewForSite('https://example.com/first', 'https://example.com', { timeoutMs: 60 });
    const second = fetchViaWebviewForSite('https://example.com/second', 'https://example.com', { timeoutMs: 60 });
    await new Promise((r) => setTimeout(r, 35));
    completeHiddenWebviewRequest(current.id, { ok: true, url: current.url, html: '<html>1</html>', title: '1' });
    await first;
    await new Promise((r) => setTimeout(r, 35)); // would have expired old 60ms budget
    assert.equal(current.url, 'https://example.com/second');
    completeHiddenWebviewRequest(current.id, { ok: true, url: current.url, html: '<html>2</html>', title: '2' });
    const r2 = await second;
    assert.equal(r2.title, '2');
  } finally {
    unsub();
  }
});

await check('failure propagates for active request', async () => {
  const unsub = subscribeHiddenWebview((req) => {
    if (!req) return;
    queueMicrotask(() => failHiddenWebviewRequest(req.id, new Error('boom')));
  });
  try {
    await assert.rejects(() => fetchViaWebviewForSite('https://example.com/fail', 'https://example.com'), /boom/);
  } finally {
    unsub();
  }
});

console.log(`\n${passed} passed`);
