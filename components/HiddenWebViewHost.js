import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';

import {
  completeHiddenWebviewRequest,
  failHiddenWebviewRequest,
  subscribeHiddenWebview,
  validateSameOriginUrl,
} from '../lib/hiddenWebview';

/**
 * Hidden WebView host for LNReader-compatible fetchViaWebview().
 * Security: same-origin request/nav/result validation, no cookie/storage exposure to plugins.
 * Limitation: WebView cookies/storage are app-global (not per-plugin isolated).
 */
const buildExtractorScript = (req) => {
  const selectorJson = req.waitForSelector ? JSON.stringify(req.waitForSelector) : 'null';
  const settleMs = Math.max(0, Number(req.settleMs) || 0);
  const maxWaitMs = Math.max(1000, (Number(req.timeoutMs) || 15000) - 500);

  return `
    (function() {
      if (window.__lnrHiddenExtracting) return true;
      window.__lnrHiddenExtracting = true;
      var reqId = ${JSON.stringify(req.id)};
      var selector = ${selectorJson};
      var settleMs = ${JSON.stringify(settleMs)};
      var startedAt = Date.now();
      var maxWaitMs = ${JSON.stringify(maxWaitMs)};

      function post(payload) {
        try {
          window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(payload));
        } catch (e) {
          // ignore
        }
      }

      function sendResult(ok) {
        try {
          post({
            type: 'result',
            id: reqId,
            ok: !!ok,
            url: window.location.href || '',
            title: document.title || '',
            html: document.documentElement ? document.documentElement.outerHTML : ''
          });
        } catch (err) {
          post({ type: 'error', id: reqId, message: String(err && err.message ? err.message : err) });
        }
      }

      function checkReady() {
        try {
          if (document.readyState !== 'complete') {
            setTimeout(checkReady, 150);
            return;
          }
          if (selector) {
            var matches = document.querySelectorAll(selector);
            var hasContent = Array.prototype.some.call(matches, function(el) {
              return ((el && el.textContent) || '').trim().length > 0;
            });
            if (hasContent) {
              setTimeout(function() { sendResult(true); }, settleMs);
              return;
            }
            if (Date.now() - startedAt >= maxWaitMs) {
              sendResult(false);
              return;
            }
            setTimeout(checkReady, 250);
            return;
          }
          setTimeout(function() { sendResult(true); }, settleMs);
        } catch (err) {
          post({ type: 'error', id: reqId, message: String(err && err.message ? err.message : err) });
        }
      }

      checkReady();
    })();
    true;
  `;
};

export default function HiddenWebViewHost() {
  const [activeRequest, setActiveRequest] = useState(null);
  const webViewRef = useRef(null);
  const topFrameUrlRef = useRef(null);

  useEffect(() => subscribeHiddenWebview((req) => setActiveRequest(req)), []);

  useEffect(() => {
    topFrameUrlRef.current = activeRequest?.url ?? null;
  }, [activeRequest]);

  const injectExtractor = useCallback(() => {
    if (!activeRequest) return;
    webViewRef.current?.injectJavaScript(buildExtractorScript(activeRequest));
  }, [activeRequest]);

  const handleNavigationStateChange = useCallback(
    (nav) => {
      if (!activeRequest) return;
      if (nav?.url) topFrameUrlRef.current = nav.url;
      if (nav?.loading) return;
      injectExtractor();
    },
    [activeRequest, injectExtractor],
  );

  const handleMessage = useCallback(
    (event) => {
      if (!activeRequest) return;
      try {
        const raw = event?.nativeEvent?.data;
        const payload = JSON.parse(typeof raw === 'string' ? raw : '{}');
        if (payload?.id !== activeRequest.id) return;

        if (payload.type === 'result') {
          const finalUrl = validateSameOriginUrl(
            String(payload.url || activeRequest.url),
            activeRequest.allowedOrigin,
          );
          completeHiddenWebviewRequest(activeRequest.id, {
            ok: Boolean(payload.ok),
            url: finalUrl,
            html: String(payload.html || ''),
            title: String(payload.title || ''),
          });
          return;
        }

        if (payload.type === 'error') {
          failHiddenWebviewRequest(
            activeRequest.id,
            new Error(payload.message || 'fetchViaWebview: extraction failed'),
          );
        }
      } catch (err) {
        failHiddenWebviewRequest(
          activeRequest.id,
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    },
    [activeRequest],
  );

  const handleError = useCallback(
    (event) => {
      if (!activeRequest) return;
      failHiddenWebviewRequest(
        activeRequest.id,
        new Error(
          event?.nativeEvent?.description || 'fetchViaWebview: WebView error',
        ),
      );
    },
    [activeRequest],
  );

  const handleHttpError = useCallback(
    (event) => {
      if (!activeRequest || activeRequest.waitForSelector) return;
      const { statusCode, url, description } = event?.nativeEvent || {};
      if (typeof statusCode !== 'number' || statusCode < 400) return;
      const currentTopUrl = topFrameUrlRef.current;
      if (currentTopUrl && url && url !== currentTopUrl && url !== activeRequest.url) {
        return;
      }
      failHiddenWebviewRequest(
        activeRequest.id,
        new Error(
          description
            ? `fetchViaWebview: HTTP ${statusCode} (${description})`
            : `fetchViaWebview: HTTP ${statusCode}`,
        ),
      );
    },
    [activeRequest],
  );

  const handleShouldStartLoadWithRequest = useCallback(
    (request) => {
      if (!activeRequest) return false;
      const url = request?.url;
      if (!url || url === 'about:blank') return true;
      try {
        validateSameOriginUrl(url, activeRequest.allowedOrigin);
        if (request.isTopFrame !== false) topFrameUrlRef.current = url;
        return true;
      } catch (err) {
        // Android may omit isTopFrame (undefined); fail fast only when explicitly top-frame.
        if (request.isTopFrame === true) {
          failHiddenWebviewRequest(
            activeRequest.id,
            err instanceof Error ? err : new Error(String(err)),
          );
        }
        return false;
      }
    },
    [activeRequest],
  );

  const source = useMemo(() => (activeRequest ? { uri: activeRequest.url } : undefined), [activeRequest]);

  if (!activeRequest || !source) return null;

  return (
    <View style={styles.hiddenContainer} pointerEvents="none">
      <WebView
        key={activeRequest.id}
        ref={webViewRef}
        source={source}
        originWhitelist={['*']}
        javaScriptEnabled={true}
        domStorageEnabled={true}
        thirdPartyCookiesEnabled={true}
        sharedCookiesEnabled={true}
        setSupportMultipleWindows={false}
        onLoadEnd={injectExtractor}
        onNavigationStateChange={handleNavigationStateChange}
        onShouldStartLoadWithRequest={handleShouldStartLoadWithRequest}
        onMessage={handleMessage}
        onError={handleError}
        onHttpError={handleHttpError}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  hiddenContainer: {
    height: 1,
    width: 1,
    left: -10,
    top: -10,
    opacity: 0,
    overflow: 'hidden',
    position: 'absolute',
  },
});
