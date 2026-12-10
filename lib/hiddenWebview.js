/**
 * LNReader-compatible hidden WebView fetch helper (singleton).
 * Behavioral reference: LNReader PR #2128 hiddenWebview helper.
 *
 * Security model:
 * - same-origin URL validation before queueing
 * - only http/https
 * - request is bound to trusted plugin site origin
 * - caller receives only { ok, url, html, title }
 * - no cookies/tokens/storage exposed
 *
 * Limitation: Android WebView cookies/storage are app-global, not isolated per plugin.
 */

export const DEFAULT_HIDDEN_WEBVIEW_TIMEOUT_MS = 15000;
export const DEFAULT_HIDDEN_WEBVIEW_SETTLE_MS = 300;

let nextId = 1;
let activeRequest = null;
const queue = [];
const listeners = new Set();
const requestTimers = new Map();

const clearRequestTimer = (id) => {
  const timer = requestTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    requestTimers.delete(id);
  }
};

const startRequestTimer = (id, timeoutMs) => {
  clearRequestTimer(id);
  requestTimers.set(
    id,
    setTimeout(() => failTimedOutRequest(id), timeoutMs),
  );
};

const notify = () => {
  listeners.forEach((listener) => listener(activeRequest));
};

const settleRequest = (req, settle) => {
  clearRequestTimer(req.id);
  settle(req);
};

const pump = () => {
  if (activeRequest || queue.length === 0 || listeners.size === 0) {
    return false;
  }
  activeRequest = queue.shift() || null;
  if (activeRequest) {
    // Fresh timeout budget when a queued request becomes active.
    startRequestTimer(activeRequest.id, activeRequest.timeoutMs);
  }
  notify();
  return activeRequest !== null;
};

const settleActiveRequest = (id, settle) => {
  if (!activeRequest || activeRequest.id !== id) return;
  const req = activeRequest;
  activeRequest = null;
  notify();
  settleRequest(req, settle);
  pump();
};

const failTimedOutRequest = (id) => {
  if (activeRequest?.id === id) {
    settleActiveRequest(id, (req) =>
      req.reject(new Error('fetchViaWebview: timed out waiting for page')),
    );
    return;
  }
  const queuedIndex = queue.findIndex((req) => req.id === id);
  if (queuedIndex !== -1) {
    const [req] = queue.splice(queuedIndex, 1);
    settleRequest(req, (r) =>
      r.reject(
        new Error(
          listeners.size === 0
            ? 'fetchViaWebview: timed out waiting for HiddenWebViewHost'
            : 'fetchViaWebview: timed out waiting for page',
        ),
      ),
    );
  }
};

export function subscribeHiddenWebview(listener) {
  listeners.add(listener);
  if (!pump()) {
    listener(activeRequest);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && activeRequest) {
      settleActiveRequest(activeRequest.id, (r) =>
        r.reject(new Error('fetchViaWebview: HiddenWebViewHost unmounted')),
      );
    }
  };
}

export function completeHiddenWebviewRequest(id, result) {
  settleActiveRequest(id, (req) => req.resolve(result));
}

export function failHiddenWebviewRequest(id, error) {
  settleActiveRequest(id, (req) => req.reject(error));
}

export function validateSameOriginUrl(url, site) {
  if (!site) {
    throw new Error('fetchViaWebview: plugin site is not configured');
  }
  let targetUrl;
  let siteUrl;
  try {
    targetUrl = new URL(String(url));
    siteUrl = new URL(String(site));
  } catch {
    throw new Error('fetchViaWebview: invalid URL');
  }

  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    throw new Error('fetchViaWebview: unsupported protocol');
  }

  if (targetUrl.origin !== siteUrl.origin) {
    throw new Error(
      `fetchViaWebview: cross-origin URL (${targetUrl.origin}) is not allowed for ${siteUrl.origin}`,
    );
  }

  return targetUrl.toString();
}

export function fetchViaWebviewForSite(url, site, options) {
  const validatedUrl = validateSameOriginUrl(url, site);
  const timeoutMs =
    typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_HIDDEN_WEBVIEW_TIMEOUT_MS;
  const settleMs =
    typeof options?.settleMs === 'number' && Number.isFinite(options.settleMs) && options.settleMs >= 0
      ? options.settleMs
      : DEFAULT_HIDDEN_WEBVIEW_SETTLE_MS;

  return new Promise((resolve, reject) => {
    const id = nextId++;
    const req = {
      id,
      url: validatedUrl,
      allowedOrigin: new URL(validatedUrl).origin,
      waitForSelector:
        typeof options?.waitForSelector === 'string' && options.waitForSelector
          ? options.waitForSelector
          : undefined,
      timeoutMs,
      settleMs,
      resolve,
      reject,
    };
    startRequestTimer(id, timeoutMs);
    queue.push(req);
    pump();
  });
}

/** Test-only helper. Not used by app runtime. */
export function __resetHiddenWebviewForTests() {
  for (const timer of requestTimers.values()) clearTimeout(timer);
  requestTimers.clear();
  queue.length = 0;
  activeRequest = null;
  listeners.clear();
  nextId = 1;
}
