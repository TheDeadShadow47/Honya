import { memo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { useAppTheme } from '../hooks/useAppTheme';
import { RADIUS } from '../theme/theme';

/** expo-image matches LNReader's image pipeline and handles webp/remote covers more reliably on Android than RN core Image. */
const Cover = memo(function Cover({ uri, width, height, radius = RADIUS.md, title, style, headers }) {
  const theme = useAppTheme();
  const [failedUri, setFailedUri] = useState(null); // keyed by URI so a regenerated or replaced cover gets a fresh try
  const showImage = !!uri && failedUri !== uri;
  const source = headers && Object.keys(headers).length ? { uri, headers } : uri;

  return (
    <View
      style={[
        { width, height, borderRadius: radius, backgroundColor: theme.surface2, overflow: 'hidden' },
        style,
      ]}
    >
      {showImage ? (
        <Image
          source={source}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          transition={0}
          cachePolicy="memory-disk"
          recyclingKey={uri}
          onError={() => setFailedUri(uri)}
        />
      ) : (
        <View style={styles.fallback}>
          <Text numberOfLines={3} style={{ color: theme.textMuted, fontSize: 11, textAlign: 'center' }}>
            {title ?? ''}
          </Text>
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  fallback: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', padding: 6 },
});

export default Cover;
