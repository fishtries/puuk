import React from 'react';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from '../localization/useLanguage';

export default function TabContentPlaceholder({ covers = false, heroHeight = 0, library }) {
  const translate = useTranslation();
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityState={{ busy: true }}
      accessibilityLabel={translate('loading')}
      pointerEvents="none"
    >
      {heroHeight > 0 && <View style={[styles.hero, { height: heroHeight }]} />}
      {library === 'full' && (
        <>
          <View style={styles.featuredRow} testID="library-featured-placeholder">
            <View style={styles.featured} />
            <View style={styles.featured} />
          </View>
          <View style={styles.savedHeading}>
            <View style={styles.heading} />
          </View>
          <View style={styles.controls}>
            <View style={[styles.row, styles.filters]} />
            <View style={[styles.row, styles.sort]} />
          </View>
        </>
      )}
      <View style={!library && [styles.section, heroHeight > 0 && styles.homeSection]}>
        {(covers || library) && (
          <View style={styles.covers} testID={library ? 'library-grid-placeholder' : undefined}>
            <View style={styles.cover} />
            <View style={styles.cover} />
          </View>
        )}
        {!library && (
          <>
            <View style={styles.heading} />
            <View style={styles.row} />
            <View style={styles.row} />
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  hero: { backgroundColor: '#171311', borderBottomLeftRadius: 32, borderBottomRightRadius: 32 },
  homeSection: { paddingHorizontal: 20 },
  section: { paddingTop: 8, gap: 8 },
  featuredRow: { flexDirection: 'row', gap: 12, marginBottom: 18 },
  featured: { flex: 1, height: 72, backgroundColor: '#1C1C1E', borderRadius: 12, borderCurve: 'continuous' },
  savedHeading: { height: 21, justifyContent: 'center', marginBottom: 8 },
  controls: { flexDirection: 'row', gap: 8, marginBottom: 12 },
  filters: { flex: 1, borderRadius: 22 },
  sort: { width: 44, borderRadius: 22 },
  covers: { flexDirection: 'row', gap: 12, marginBottom: 16 },
  cover: { flex: 1, aspectRatio: 1, backgroundColor: '#1C1C1E', borderRadius: 12 },
  heading: { width: '38%', height: 15, backgroundColor: '#262628', borderRadius: 4 },
  row: { minHeight: 44, backgroundColor: '#1C1C1E', borderRadius: 10 },
});
