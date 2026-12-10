// Restricted scope mirrors LNETReader's plugin helpers so published bundles run unmodified.
import * as cheerioSlim from 'cheerio/slim';

function looksLikeHtmlDocument(html) {
  return /^\s*<\s*(!doctype\b|html\b|head\b|body\b|!--)/i.test(html);
}

/**
 * Metro/React Native cannot bundle full cheerio (node:stream/undici). Use cheerio/slim but
 * normalize HTML fragments so plugin patterns like `cheerio.load(fragment); $('body').html()`
 * behave like full cheerio/LNReader. Full documents, XML (`xmlMode`/`xml`) and explicit
 * fragment mode (`isDocument === false`) are passed through unchanged, as full cheerio does.
 */
const loadCheerio = (content, options, isDocument) => {
  const passThrough = isDocument === false || !!(options && typeof options === 'object' && (options.xmlMode || options.xml));
  if (!passThrough && typeof content === 'string' && content.trim() !== '' && !looksLikeHtmlDocument(content)) {
    return cheerioSlim.load(`<html><body>${content}</body></html>`, options, isDocument);
  }
  return cheerioSlim.load(content, options, isDocument);
};

const cheerio = { ...cheerioSlim, load: loadCheerio };
import * as htmlparser2 from 'htmlparser2';
import dayjs from 'dayjs';
import { createPluginStorageBackend as createSqlitePluginStorageBackend } from './pluginStorage.js';
import { fetchViaWebviewForSite } from './hiddenWebview.js';

const cache = new Map();

/** Matches src/types/constants.ts (plugins repo) and src/plugins/types/index.ts (LNReader). */
const NovelStatus = {
  Unknown: 'Unknown',
  Ongoing: 'Ongoing',
  Completed: 'Completed',
  Licensed: 'Licensed',
  PublishingFinished: 'Publishing Finished',
  Cancelled: 'Cancelled',
  OnHiatus: 'On Hiatus',
  STUB: 'STUB',
  Inactive: 'Inactive',
};

/** Matches FilterTypes in src/types/filters.ts. Note ExcludableCheckboxGroup is 'XCheckbox'. */
const FilterTypes = {
  Text: 'Text',
  Picker: 'Picker',
  Checkbox: 'Checkbox',
  Switch: 'Switch',
  ExcludableCheckboxGroup: 'XCheckbox',
};

/** Subset of LNReader's plugin error contract used by compiled plugins. */
const PluginError = {
  Captcha: 'Captcha error, please open in webview',
  Cloudflare: 'Cloudflare is blocking requests. Try again later.',
  RateLimited: 'Too many requests (429). Please try again later.',
  NotFound: 'Content not found (404), it may have been removed from this source.',
  NovelNotFound: 'Novel not found (404), it may have been removed from this source.',
  ChapterNotFound: 'Chapter not found (404), it may have been removed from this source.',
  AuthRequired: 'Authentication required. Please log in via WebView.',
  EmptyContent: 'No readable content was found.',
  InvalidResponse: 'Invalid response from source.',
  NetworkError: 'Could not reach site, please try to open in webview.',
};

const PLUGIN_ERROR_CODES = Object.values(PluginError);
const STATUS_TO_CODE = {
  401: PluginError.AuthRequired,
  403: PluginError.Cloudflare,
  404: PluginError.NotFound,
  429: PluginError.RateLimited,
  503: PluginError.Cloudflare,
};

function createPluginError(code, options) {
  const error = new Error(options?.message || code);
  error.name = 'PluginError';
  error.code = code;
  if (options?.status !== undefined) error.status = options.status;
  if (options?.url) error.url = options.url;
  return error;
}

function httpError(status, message, url) {
  const code = STATUS_TO_CODE[status] ?? PluginError.NetworkError;
  const fallback =
    code === PluginError.NetworkError && status
      ? `Could not reach site (${status}), please try to open in webview.`
      : code;
  return createPluginError(code, { status, message: message || fallback, url });
}

function checkResponse(response, options) {
  if (response?.ok || (options?.search && response?.status === 404)) return response;
  if (response?.status === 404 && options?.notFoundCode) {
    throw createPluginError(options.notFoundCode, {
      status: response.status,
      message: options.message,
      url: response.url || undefined,
    });
  }
  throw httpError(response?.status, options?.message, response?.url || undefined);
}

function isPluginError(error) {
  return error instanceof Error && typeof error.code === 'string' && PLUGIN_ERROR_CODES.includes(error.code);
}

function isChallengeHtml(html = '', requestUrl, responseUrl) {
  if (/^https?:\/\/(?:play\.google\.com|apps\.apple\.com)(?:[/?#]|$)/i.test(responseUrl || '')) return false;
  if (requestUrl && responseUrl) {
    try {
      const req = new URL(requestUrl).hostname.toLowerCase().replace(/^www\./, '').split('.').slice(0, -1).join('.');
      const res = new URL(responseUrl).hostname.toLowerCase().replace(/^www\./, '').split('.').slice(0, -1).join('.');
      if (req && res && req !== res) return true;
    } catch {}
  }
  const title = (String(html).match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').trim().toLowerCase();
  if (!title) return false;
  return ['bot verification', 'you are being redirected...', 'un instant...', 'one moment...', 'just a moment...', 'redirecting...', 'attention required! | cloudflare'].includes(title) || /\bcloudflare\b/i.test(title);
}

function assertNoChallenge(html, requestUrl, responseUrl, message) {
  if (/^https?:\/\/(?:play\.google\.com|apps\.apple\.com)(?:[/?#]|$)/i.test(responseUrl || '')) {
    throw createPluginError(PluginError.InvalidResponse, {
      message: message || 'Site redirected to an app store; content is unavailable on the web.',
      url: responseUrl,
    });
  }
  if (isChallengeHtml(html, requestUrl, responseUrl)) {
    throw createPluginError(PluginError.Captcha, { status: 403, message, url: responseUrl || requestUrl });
  }
}

/** Matches the deprecated defaultCover LNReader injects for @libs/defaultCover. */
const defaultCover =
  'https://github.com/LNReader/lnreader-plugins/blob/master/public/static/coverNotAvailable.webp?raw=true';

// Default to the real SQLite backend (statically imported for Metro). Tests can override via setPluginStorageBackendFactory().
let storageBackendFactory = typeof createSqlitePluginStorageBackend === 'function' ? createSqlitePluginStorageBackend : null;

export function setPluginStorageBackendFactory(factory) {
  storageBackendFactory = typeof factory === 'function' ? factory : null;
}

function getStorageBackend(pluginId) {
  if (!storageBackendFactory) return null;
  try {
    return storageBackendFactory(pluginId);
  } catch {
    return null;
  }
}

/** Persists per plugin. Uses SQLite backend in app runtime; falls back to in-memory (tests/unsupported). */
class PluginStorage {
  constructor(pluginId) {
    this.pluginId = pluginId;
    this.prefix = `${pluginId}::db::`;
    this.db = new Map();
    this.backend = getStorageBackend(pluginId);
  }
  set(key, value, expires) {
    if (this.backend) {
      try {
        this.backend.set(key, value, expires);
        return;
      } catch {
        // fall back to memory
      }
    }
    this.db.set(this.prefix + key, {
      created: new Date(),
      value,
      expires: expires instanceof Date ? expires.getTime() : expires,
    });
  }
  get(key, raw) {
    if (this.backend) {
      try {
        return this.backend.get(key, raw);
      } catch {
        // fall back to memory
      }
    }
    const item = this.db.get(this.prefix + key);
    if (item === undefined) return undefined;
    if (item.expires && Date.now() > item.expires) {
      this.delete(key);
      return undefined;
    }
    return raw ? item : item.value;
  }
  delete(key) {
    if (this.backend) {
      try {
        this.backend.delete(key);
        return;
      } catch {
        // fall back to memory
      }
    }
    this.db.delete(this.prefix + key);
  }
  clearAll() {
    if (this.backend) {
      try {
        this.backend.clearAll();
        return;
      } catch {
        // fall back to memory
      }
    }
    for (const key of this.getAllKeys()) this.delete(key);
  }
  getAllKeys() {
    if (this.backend) {
      try {
        return this.backend.getAllKeys();
      } catch {
        // fall back to memory
      }
    }
    return [...this.db.keys()].filter((k) => k.startsWith(this.prefix)).map((k) => k.slice(this.prefix.length));
  }
}

class PluginLocalStorage {
  constructor(pluginId) {
    this.prefix = `${pluginId}::localStorage`;
    this.db = {};
  }
  get() {
    return this.db[this.prefix];
  }
}

class PluginSessionStorage {
  constructor(pluginId) {
    this.prefix = `${pluginId}::sessionStorage`;
    this.db = {};
  }
  get() {
    return this.db[this.prefix];
  }
}

// Android user agent is required by most of these sites.
const USER_AGENT = 'Mozilla/5.0 (Android 14; Mobile) LNReader/3.0.0';

const makeInit = (init) => {
  const defaultHeaders = {
    Connection: 'keep-alive',
    Accept: '*/*',
    'Accept-Language': '*',
    'Sec-Fetch-Mode': 'cors',
    'Accept-Encoding': 'gzip, deflate',
    'Cache-Control': 'max-age=0',
    'User-Agent': USER_AGENT,
  };
  if (init?.headers) {
    if (typeof Headers !== 'undefined' && init.headers instanceof Headers) {
      if (!init.headers.get('User-Agent') && defaultHeaders['User-Agent']) {
        init.headers.set('User-Agent', defaultHeaders['User-Agent']);
      }
    } else {
      init.headers = { ...defaultHeaders, ...init.headers };
    }
  } else {
    init = { ...init, headers: defaultHeaders };
  }
  return init;
};

const fetchApi = async (url, init) => fetch(url, makeInit(init));

const fetchText = async (url, init, encoding) => {
  try {
    const res = await fetch(url, makeInit(init));
    if (!res.ok) return '';
    const buf = await res.arrayBuffer();
    if (encoding && typeof TextDecoder !== 'undefined' && TextDecoder) {
      try {
        return new TextDecoder(encoding).decode(buf);
      } catch {
      }
    }
    return new TextDecoder('utf-8').decode(buf);
  } catch {
    return '';
  }
};

const unsupported = (name) => {
  const error = new Error(
    `This source uses ${name}, which this app does not support yet. See LNReader's helper modules for reference.`,
  );
  error.name = 'UnsupportedFeatureError';
  throw error;
};

const fetchProto = async () => unsupported('fetchProto (protobuf requests)');
const fetchFile = async () => unsupported('fetchFile (binary file requests)');

/** AES-GCM (from @noble/ciphers in LNReader). Not bundled here. */
const gcm = () => unsupported('gcm (AES encryption)');

/** Matches src/plugins/helpers/isAbsoluteUrl.ts. */
const isUrlAbsolute = (url) => {
  if (url) {
    if (url.indexOf('//') === 0) return true;
    if (url.indexOf('://') === -1) return false;
    if (url.indexOf('.') === -1) return false;
    if (url.indexOf('/') === -1) return false;
    if (url.indexOf(':') > url.indexOf('/')) return false;
    if (url.indexOf('://') < url.indexOf('.')) return true;
  }
  return false;
};

function makeFetchShim(pluginSite) {
  return {
    fetchApi,
    fetchText,
    fetchProto,
    fetchFile,
    // Bound to the trusted plugin site; plugins cannot override the site.
    fetchViaWebview: (url, options) => fetchViaWebviewForSite(url, pluginSite, options),
  };
}

/** The fixed table of modules plugin code may require(). */
const REQUIRE_TABLE = {
  cheerio: () => cheerio,
  htmlparser2: () => htmlparser2,
  dayjs: () => dayjs,
  '@libs/fetch': (_pluginId, pluginSite) => makeFetchShim(pluginSite),
  '@libs/novelStatus': () => ({ NovelStatus }),
  '@libs/defaultCover': () => ({ defaultCover }),
  '@libs/pluginError': () => ({
    PluginError,
    createPluginError,
    httpError,
    checkResponse,
    isPluginError,
    isChallengeHtml,
    assertNoChallenge,
  }),
  '@libs/storage': (pluginId) => ({
    storage: new PluginStorage(pluginId),
    localStorage: new PluginLocalStorage(pluginId),
    sessionStorage: new PluginSessionStorage(pluginId),
  }),
  '@libs/filterInputs': () => ({ FilterTypes }),
  '@libs/isAbsoluteUrl': () => ({ isUrlAbsolute }),
  '@libs/aes': () => ({ gcm }),
  // Plugin repo tsconfig maps both `@/` and `@libs/` to src/, so bundles may use either spelling.
  '@/libs/fetch': (_pluginId, pluginSite) => makeFetchShim(pluginSite),
  '@/libs/novelStatus': () => ({ NovelStatus }),
  '@/libs/defaultCover': () => ({ defaultCover }),
  '@/libs/pluginError': () => ({
    PluginError,
    createPluginError,
    httpError,
    checkResponse,
    isPluginError,
    isChallengeHtml,
    assertNoChallenge,
  }),
  '@/libs/storage': (pluginId) => ({
    storage: new PluginStorage(pluginId),
    localStorage: new PluginLocalStorage(pluginId),
    sessionStorage: new PluginSessionStorage(pluginId),
  }),
  '@/libs/filterInputs': () => ({ FilterTypes }),
  '@/libs/isAbsoluteUrl': () => ({ isUrlAbsolute }),
  '@/libs/aes': () => ({ gcm }),
  '@/types/constants': () => ({ NovelStatus, defaultCover, PluginError }),
};

function makeRequire(pluginId, pluginSite) {
  return (name) => {
    const resolve = REQUIRE_TABLE[name];
    if (!resolve) {
      throw new Error(`This source uses an unsupported module ("${name}") and can't run in this app yet.`);
    }
    return resolve(pluginId, pluginSite);
  };
}

const ALLOWED_GLOBALS = () => ({
  fetch: fetchApi,
  URL,
  URLSearchParams,
  TextDecoder: typeof TextDecoder !== 'undefined' ? TextDecoder : undefined,
  encodeURIComponent,
  decodeURIComponent,
  JSON,
  Math,
  Date,
  Number,
  String,
  Boolean,
  Array,
  Object,
  RegExp,
  Promise,
  Error,
  isNaN,
  parseInt,
  parseFloat,
  console: { log: () => {}, warn: () => {}, error: () => {} },
});

function normalizePluginSite(site) {
  if (typeof site !== 'string' || !site.trim()) return undefined;
  try {
    const u = new URL(site);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}

/** Restricts ambient globals; require() resolves to the shimmed table above. */
function evaluatePlugin(code, pluginId, pluginSite) {
  const scope = ALLOWED_GLOBALS();
  // Bind webview fetch to trusted plugin site (record first, then instance fallback handled by caller).
  scope.require = makeRequire(pluginId, pluginSite);
  const names = Object.keys(scope);
  const shadow = ['process', 'global', 'globalThis', 'window', 'document', '__DEV__'];
  const factory = new Function(
    ...names,
    ...shadow,
    `"use strict";
     const module = { exports: {} };
     const exports = module.exports;
     ${code}
     ;return (typeof plugin !== 'undefined' && plugin)
        || module.exports.default
        || module.exports.plugin
        || module.exports;`,
  );
  const instance = factory(...names.map((n) => scope[n]), ...shadow.map(() => undefined));
  if (!instance || typeof instance !== 'object') {
    throw new Error(`Plugin "${pluginId}" did not export a usable object.`);
  }
  return instance;
}

const IMAGE_UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36';

function normalizeImageRequestInit(plugin) {
  if (!plugin || typeof plugin !== 'object') return;
  if (!plugin.imageRequestInit || typeof plugin.imageRequestInit !== 'object') {
    plugin.imageRequestInit = { headers: { 'User-Agent': IMAGE_UA } };
    return;
  }
  if (!plugin.imageRequestInit.headers || typeof plugin.imageRequestInit.headers !== 'object') {
    plugin.imageRequestInit.headers = { 'User-Agent': IMAGE_UA };
    return;
  }
  const hasUA = Object.keys(plugin.imageRequestInit.headers).some((h) => h.toLowerCase() === 'user-agent');
  if (!hasUA) plugin.imageRequestInit.headers['User-Agent'] = IMAGE_UA;
}

export function loadPlugin(record) {
  const cacheKey = `${record.id}@${record.version}`;
  if (!cache.has(cacheKey)) {
    const trustedSite = normalizePluginSite(record?.site);
    let instance = evaluatePlugin(record.code, record.id, trustedSite);
    // If record.site is missing/invalid, fall back to plugin-declared site (validated) and re-evaluate
    // so fetchViaWebview is bound to a trusted origin. This only happens on first load for that record.
    if (!trustedSite) {
      const fallbackSite = normalizePluginSite(instance?.site);
      if (fallbackSite) {
        instance = evaluatePlugin(record.code, record.id, fallbackSite);
      }
    }
    normalizeImageRequestInit(instance);
    cache.set(cacheKey, instance);
  }
  return cache.get(cacheKey);
}

export function unloadPlugin(pluginId) {
  [...cache.keys()].filter((k) => k.startsWith(`${pluginId}@`)).forEach((k) => cache.delete(k));
}

export function getPluginImageHeaders(pluginId) {
  if (!pluginId) return undefined;
  for (const [key, plugin] of cache.entries()) {
    if (key === pluginId || key.startsWith(`${pluginId}@`)) {
      const headers = plugin?.imageRequestInit?.headers;
      if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined;
      // RN Image expects string header values.
      const out = {};
      for (const [k, v] of Object.entries(headers)) {
        if (typeof v === 'string') out[k] = v;
        else if (v != null) out[k] = String(v);
      }
      return Object.keys(out).length ? out : undefined;
    }
  }
  return undefined;
}

const call = async (instance, candidates, args, fallback) => {
  for (const name of candidates) {
    if (typeof instance[name] === 'function') return instance[name](...args);
  }
  if (fallback !== undefined) return fallback;
  throw new Error(`Plugin is missing one of: ${candidates.join(', ')}`);
};

const toList = (v) => (Array.isArray(v) ? v : []);

export const pluginApi = {
  popular: async (p, page = 1) =>
    toList(
      await call(p, ['popularNovels', 'fetchPopular', 'getPopular'], [page, { showLatestNovels: false, filters: p.filters ?? {} }], []),
    ),
  latest: async (p, page = 1) =>
    toList(
      await call(p, ['latestNovels', 'popularNovels', 'fetchLatest'], [page, { showLatestNovels: true, filters: p.filters ?? {} }], []),
    ),
  search: async (p, query, page = 1) => toList(await call(p, ['searchNovels', 'fetchSearch', 'searchNovel'], [query, page], [])),
  novel: async (p, path) => {
    const detail = await call(p, ['parseNovel', 'fetchNovel', 'parseNovelAndChapters'], [path]);
    if (!detail || typeof detail !== 'object') return detail;
    const total = Number(detail.totalPages);
    if (total > 1 && typeof p.parsePage === 'function') {
      const chapters = toList(detail.chapters);
      for (let page = 2; page <= total; page += 1) {
        try {
          const res = await p.parsePage(path, String(page));
          if (Array.isArray(res?.chapters)) chapters.push(...res.chapters);
        } catch (e) {
          // Keep partial chapter list; some sources fail on later pages.
          console.warn(`[pluginEngine] parsePage failed for ${path} page ${page}:`, e?.message ?? e);
          break;
        }
      }
      return { ...detail, chapters };
    }
    if (!Array.isArray(detail.chapters)) return { ...detail, chapters: toList(detail.chapters) };
    return detail;
  },
  chapter: (p, path) => call(p, ['parseChapter', 'fetchChapter'], [path], ''),
};
