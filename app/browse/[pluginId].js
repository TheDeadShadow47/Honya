import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, Text, useWindowDimensions, View } from 'react-native';
import { useLocalSearchParams, useRouter, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useStore } from '../../store/useStore';
import { useAppTheme } from '../../hooks/useAppTheme';
import { useI18n } from '../../hooks/useI18n';
import { loadPlugin, pluginApi } from '../../lib/pluginEngine';
import { decodeNavParam } from '../../lib/navIds';
import { upsertNovel } from '../../db/database';
import { Button, Chip, EmptyState, Field } from '../../components/MD3';
import Ripple from '../../components/Ripple';
import { RADIUS } from '../../theme/theme';
import NovelCard from '../../components/NovelCard';

const GAP = 12;
const PADDING = 16;

export default function BrowsePluginScreen() {
  const { pluginId } = useLocalSearchParams();
  const id = decodeNavParam(pluginId);
  const theme = useAppTheme();
  const router = useRouter();
  const navigation = useNavigation();
  const { t } = useI18n();
  const { width } = useWindowDimensions();
  const record = useStore((s) => s.installedExtensions[id]);
  const columns = useStore((s) => s.prefs.gridColumns);

  const [mode, setMode] = useState('popular');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const { instance, loadError } = useMemo(() => {
    if (!record) return { instance: null, loadError: null };
    try {
      return { instance: loadPlugin(record), loadError: null };
    } catch (e) {
      return { instance: null, loadError: e.message };
    }
  }, [record]);

  const openBrowser = useCallback(() => {
    const site = typeof record?.site === 'string' ? record.site.trim() : '';
    router.push({
      pathname: '/browser',
      params: {
        source: 'browse',
        pluginId: id,
        url: site,
        origin: site,
        title: record?.name ?? t('browser.title'),
      },
    });
  }, [record?.site, record?.name, router, t, id]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: record?.name ?? t('browse.title'),
      headerRight: () => (
        <View style={{ borderRadius: RADIUS.pill, overflow: 'hidden' }}>
          <Ripple onPress={openBrowser} borderless accessibilityLabel={t('browse.openBrowser')}>
            <View style={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }}>
              <Ionicons name="globe-outline" size={22} color={theme.text} />
            </View>
          </Ripple>
        </View>
      ),
    });
  }, [navigation, record?.name, t, openBrowser, theme.text]);

  const load = useCallback(
    async (nextPage, replace) => {
      if (!instance) return;
      setLoading(true);
      setError(null);
      try {
        const raw =
          mode === 'search' && query.trim()
            ? await pluginApi.search(instance, query.trim(), nextPage)
            : mode === 'latest'
              ? await pluginApi.latest(instance, nextPage)
              : await pluginApi.popular(instance, nextPage);

        const mapped = (Array.isArray(raw) ? raw : []).map((n) => ({
          id: `${id}::${n.path ?? n.url ?? n.name}`,
          pluginId: id,
          path: n.path ?? n.url,
          title: n.name ?? n.title ?? 'Untitled',
          cover: n.cover ?? n.coverUrl ?? null,
        }));

        await Promise.all(mapped.map((n) => upsertNovel({ ...n, inLibrary: false })));
        setItems((prev) => (replace ? mapped : [...prev, ...mapped]));
        setPage(nextPage);
      } catch (e) {
        setError(e.message);
      } finally {
        setLoading(false);
      }
    },
    [instance, mode, query, id],
  );

  /* eslint-disable react-hooks/exhaustive-deps, react-hooks/set-state-in-effect */
  useEffect(() => {
    if (instance && mode !== 'search') load(1, true);
  }, [instance, mode]);
  /* eslint-enable react-hooks/exhaustive-deps, react-hooks/set-state-in-effect */

  const cardWidth = (width - PADDING * 2 - GAP * (columns - 1)) / columns;
  const renderItem = useCallback(({ item }) => <NovelCard novel={item} width={cardWidth} />, [cardWidth]);

  if (!record) {
    return (
      <EmptyState
        icon="apps-outline"
        title={t('browse.notInstalledTitle')}
        subtitle={t('browse.notInstalledSubtitle')}
        action={<Button label={t('browse.openExtensions')} onPress={() => router.push('/settings/extensions')} />}
      />
    );
  }


  return (
    <View style={{ flex: 1, backgroundColor: theme.background }}>
      <View style={{ paddingHorizontal: PADDING, paddingTop: 12, gap: 10 }}>
        <View style={{ flexDirection: 'row' }}>
          <Chip label={t('browse.modePopular')} selected={mode === 'popular'} onPress={() => setMode('popular')} />
          <Chip label={t('browse.modeLatest')} selected={mode === 'latest'} onPress={() => setMode('latest')} />
          <Chip label={t('browse.modeSearch')} selected={mode === 'search'} onPress={() => setMode('search')} />
        </View>
        {mode === 'search' ? (
          <Field
            value={query}
            onChangeText={setQuery}
            placeholder={t('browse.searchPlaceholder')}
            returnKeyType="search"
            onSubmitEditing={() => load(1, true)}
          />
        ) : null}
        {mode === 'search' ? (
          <Button label={t('browse.searchAction')} icon={<Ionicons name="search" size={15} color={theme.onPrimary} />} onPress={() => load(1, true)} />
        ) : null}
        {error || loadError ? <Text style={{ color: theme.error, fontSize: 12.5 }}>{error || loadError}</Text> : null}
      </View>

      <FlatList
        data={items}
        key={`cols-${columns}`}
        keyExtractor={(item, index) => `${item.id}-${index}`}
        numColumns={columns}
        columnWrapperStyle={columns > 1 ? { gap: GAP } : undefined}
        contentContainerStyle={{ padding: PADDING, gap: GAP, flexGrow: 1 }}
        renderItem={renderItem}
        removeClippedSubviews
        initialNumToRender={columns * 4}
        maxToRenderPerBatch={columns * 3}
        windowSize={7}
        onEndReachedThreshold={0.6}
        onEndReached={() => !loading && mode !== 'search' && load(page + 1, false)}
        ListFooterComponent={loading ? <ActivityIndicator color={theme.primary} style={{ marginTop: 16 }} /> : null}
        ListEmptyComponent={
          loading ? null : <EmptyState title={t('browse.emptyTitle')} subtitle={t('browse.emptySubtitle')} />
        }
      />
    </View>
  );
}
