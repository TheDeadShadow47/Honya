import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, BackHandler, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { WebView } from 'react-native-webview';
import { Ionicons } from '@expo/vector-icons';
import { useStore } from '../store/useStore';
import { useAppTheme } from '../hooks/useAppTheme';
import { useI18n } from '../hooks/useI18n';
import Ripple from '../components/Ripple';
import { Button } from '../components/MD3';
import { RADIUS } from '../theme/theme';

const readParam = (param) => {
  const raw = Array.isArray(param) ? param[0] : param;
  if (raw == null) return '';
  return String(raw);
};

const isHttpUrl = (value) => {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

// Params are passed as plain query params. Expo Router usually delivers them decoded.
// Defensively recover legacy double-encoded values without breaking valid percent-encoded URLs.
const decodeParam = (param) => {
  const value = readParam(param).trim();
  if (!value) return '';
  if (isHttpUrl(value)) return value;
  if (value.includes('%')) {
    try {
      const decoded = decodeURIComponent(value).trim();
      if (decoded && decoded !== value) {
        // Prefer decoded when raw isn't a usable URL but decoded is, or when it looks like an encoded URL.
        if (isHttpUrl(decoded) || /^https?%3A/i.test(value)) return decoded;
      }
    } catch {
      // keep raw
    }
  }
  return value;
};

function normalizeHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function normalizeOrigin(value) {
  const normalized = normalizeHttpUrl(value);
  if (!normalized) return null;
  try {
    return new URL(normalized).origin;
  } catch {
    return null;
  }
}

function isAllowedBrowserUrl(url, allowedOrigin) {
  if (!url || url === 'about:blank') return true;
  const normalized = normalizeHttpUrl(url);
  if (!normalized || !allowedOrigin) return false;
  try {
    return new URL(normalized).origin === allowedOrigin;
  } catch {
    return false;
  }
}

function IconButton({ icon, label, onPress, disabled, color }) {
  return (
    <View style={{ borderRadius: RADIUS.pill, overflow: 'hidden', opacity: disabled ? 0.4 : 1 }}>
      <Ripple onPress={disabled ? undefined : onPress} accessibilityLabel={label} borderless>
        <View style={styles.iconButton}>
          <Ionicons name={icon} size={22} color={color} />
        </View>
      </Ripple>
    </View>
  );
}

export default function BrowserScreen() {
  const params = useLocalSearchParams();
  const router = useRouter();
  const navigation = useNavigation();
  const theme = useAppTheme();
  const { t } = useI18n();
  const webViewRef = useRef(null);

  const rawUrl = useMemo(() => decodeParam(params.url), [params.url]);
  const rawTitle = useMemo(() => decodeParam(params.title), [params.title]);
  const rawSource = useMemo(() => decodeParam(params.source), [params.source]);
  const rawPluginId = useMemo(() => decodeParam(params.pluginId), [params.pluginId]);
  // The trusted origin comes from the installed source record, never from route params: this screen is
  // reachable through the `honya://browser?...` deep link, so a param-supplied origin could be attacker-chosen.
  const pluginSite = useStore((s) => s.installedExtensions[rawPluginId]?.site);
  const rawOrigin = typeof pluginSite === 'string' ? pluginSite.trim() : '';
  const allowedOrigin = useMemo(() => normalizeOrigin(rawOrigin), [rawOrigin]);
  const initialUrl = useMemo(() => {
    if (!rawUrl) return null;
    const absolute = normalizeHttpUrl(rawUrl);
    if (absolute) return absolute;
    // Novel paths may be relative to the plugin site; resolve against trusted origin only.
    if (!allowedOrigin) return null;
    try {
      const resolved = new URL(rawUrl, allowedOrigin).toString();
      return normalizeHttpUrl(resolved);
    } catch {
      return null;
    }
  }, [rawUrl, allowedOrigin]);
  const title = useMemo(() => {
    return rawTitle && rawTitle !== 'undefined' && rawTitle !== 'null' ? rawTitle : t('browser.title');
  }, [rawTitle, t]);

  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [loading, setLoading] = useState(!!initialUrl && !!allowedOrigin);
  const [error, setError] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    navigation.setOptions({ title });
  }, [navigation, title]);

  const goAppBack = useCallback(() => {
    router.back();
  }, [router]);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (canGoBack) {
        webViewRef.current?.goBack();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [canGoBack]);

  const handleShouldStartLoadWithRequest = useCallback((request) => {
    const url = request?.url;
    if (!url || url === 'about:blank') return true;
    if (isAllowedBrowserUrl(url, allowedOrigin)) return true;
    // Allow non-top-frame subresources that may be reported; block visible/top-frame navigations.
    if (request?.isTopFrame === false) return false;
    if (__DEV__) {
      console.log('[browser] blocked navigation', {
        source: rawSource || null,
        pluginId: rawPluginId || null,
        blockedUrl: url,
        trustedOrigin: allowedOrigin,
        reason: 'cross_origin_navigation',
      });
    }
    setError(t('browser.blockedUrl'));
    setLoading(false);
    return false;
  }, [allowedOrigin, t, rawSource, rawPluginId]);

  const handleNavChange = useCallback((nav) => {
    setCanGoBack(!!nav?.canGoBack);
    setCanGoForward(!!nav?.canGoForward);
    if (typeof nav?.url === 'string' && nav.url !== 'about:blank') {
      setCurrentUrl(nav.url);
    }
    if (typeof nav?.loading === 'boolean') setLoading(nav.loading);
  }, []);

  const invalidReason = !rawOrigin
    ? 'missing_origin'
    : !allowedOrigin
      ? 'invalid_origin'
      : !rawUrl
        ? 'missing_url'
        : !initialUrl
          ? 'invalid_or_unresolvable_url'
          : !isAllowedBrowserUrl(initialUrl, allowedOrigin)
            ? 'initial_url_origin_mismatch'
            : null;

  // Dev-only diagnostics for URL/origin resolution issues (no cookies/auth/storage logged).
  useEffect(() => {
    if (!__DEV__) return;
    console.log('[browser]', {
      source: rawSource || null,
      pluginId: rawPluginId || null,
      rawUrl: rawUrl || null,
      rawOrigin: rawOrigin || null,
      resolvedInitialUrl: initialUrl || null,
      trustedOrigin: allowedOrigin || null,
      invalidReason,
    });
  }, [rawSource, rawPluginId, rawUrl, rawOrigin, initialUrl, allowedOrigin, invalidReason]);

  if (invalidReason) {
    return (
      <View style={[styles.center, { backgroundColor: theme.background }]}>
        <Ionicons name="globe-outline" size={28} color={theme.textMuted} />
        <Text style={{ color: theme.text, fontSize: 16, fontWeight: '700', marginTop: 12, textAlign: 'center' }}>
          {t('browser.invalidUrl')}
        </Text>
        <Text style={{ color: theme.textMuted, fontSize: 13, marginTop: 8, textAlign: 'center' }}>
          {invalidReason === 'invalid_origin' || invalidReason === 'missing_origin'
            ? t('browser.blockedUrl')
            : invalidReason === 'initial_url_origin_mismatch'
              ? t('browser.blockedUrl')
              : (rawUrl || '')}
        </Text>
        {__DEV__ ? (
          <Text style={{ color: theme.textMuted, fontSize: 11, marginTop: 10, textAlign: 'center' }}>
            {invalidReason}
          </Text>
        ) : null}
        <Button label={t('browser.close')} onPress={goAppBack} style={{ marginTop: 18 }} />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.background }}>
      <View style={[styles.toolbar, { borderBottomColor: theme.outline, backgroundColor: theme.surface1 }]}>
        <IconButton icon="close" label={t('browser.close')} onPress={goAppBack} color={theme.text} />
        <IconButton icon="chevron-back" label={t('browser.back')} onPress={() => webViewRef.current?.goBack()} disabled={!canGoBack} color={theme.text} />
        <IconButton icon="chevron-forward" label={t('browser.forward')} onPress={() => webViewRef.current?.goForward()} disabled={!canGoForward} color={theme.text} />
        <IconButton
          icon={loading ? 'close-circle-outline' : 'reload'}
          label={loading ? t('browser.close') : t('browser.reload')}
          onPress={() => {
            if (loading) webViewRef.current?.stopLoading();
            else {
              setError(null);
              webViewRef.current?.reload();
            }
          }}
          color={theme.text}
        />
        <View style={{ flex: 1, marginLeft: 8, marginRight: 4 }}>
          <Text numberOfLines={1} style={{ color: theme.textMuted, fontSize: 12 }}>
            {currentUrl || initialUrl}
          </Text>
        </View>
        {loading ? <ActivityIndicator size="small" color={theme.primary} /> : null}
      </View>

      {error ? (
        <View style={[styles.errorBox, { backgroundColor: theme.surface2, borderColor: theme.outline }]}>
          <Text style={{ color: theme.error, fontSize: 13, flex: 1 }}>{error}</Text>
          <Button
            label={t('browser.reload')}
            variant="tonal"
            onPress={() => {
              setError(null);
              setReloadKey((k) => k + 1);
            }}
          />
        </View>
      ) : null}

      <WebView
        key={`${initialUrl}-${reloadKey}`}
        ref={webViewRef}
        source={{ uri: initialUrl }}
        originWhitelist={['*']}
        javaScriptEnabled={true}
        domStorageEnabled={true}
        setSupportMultipleWindows={false}
        onShouldStartLoadWithRequest={handleShouldStartLoadWithRequest}
        onNavigationStateChange={handleNavChange}
        onLoadStart={() => {
          setLoading(true);
          setError(null);
        }}
        onLoadEnd={() => setLoading(false)}
        onError={(e) => {
          setLoading(false);
          setError(e?.nativeEvent?.description || t('browser.loadError'));
        }}
        onHttpError={(e) => {
          const status = e?.nativeEvent?.statusCode;
          const url = e?.nativeEvent?.url;
          if (typeof status === 'number' && status >= 400) {
            // Only surface top-level page errors.
            if (!url || url === currentUrl || url === initialUrl) {
              setLoading(false);
              setError(e?.nativeEvent?.description || `HTTP ${status}`);
            }
          }
        }}
        startInLoadingState
        renderLoading={() => (
          <View style={[styles.center, { backgroundColor: theme.background }]}>
            <ActivityIndicator color={theme.primary} />
          </View>
        )}
        style={{ flex: 1, backgroundColor: theme.background }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  toolbar: {
    minHeight: 52,
    paddingHorizontal: 6,
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconButton: {
    width: 42,
    height: 42,
    alignItems: 'center',
    justifyContent: 'center',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  errorBox: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
});
