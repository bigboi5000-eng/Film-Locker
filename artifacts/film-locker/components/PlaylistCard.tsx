import React from 'react';
import { View, StyleSheet, TouchableOpacity, Dimensions } from 'react-native';
import { Text } from '@/components/AppText';
import { countNoun } from '@/components/FilterBar';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import type { Playlist } from '@workspace/api-client-react';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import { useColors } from '@/hooks/useColors';
import type { Palette } from '@/constants/colors';

const { width: SCREEN_W } = Dimensions.get('window');

/** The width this card was built at, for a horizontal strip. */
const RAIL_W = 140;

/** The cover's shape, kept whatever width the card is given. */
const COVER_RATIO = 100 / 140;

/**
 * Card width for a two-column grid: the screen, less 16 of page padding
 * each side, less a 16 gutter between the two.
 *
 * This card was drawn for a horizontal strip, where a fixed 140 is right
 * because the row scrolls and the number on screen does not matter. Reused
 * in a grid it was wrong in a way that looked like a styling accident: two
 * 140s cannot fill a phone's width, and the columnWrapper's
 * space-between pushed every bit of the slack into the gap down the
 * middle. Hence the channel of white space between the columns.
 *
 * Exported rather than guessed at each call site, so the four grids and
 * the two strips cannot drift apart.
 */
export const PLAYLIST_GRID_W = Math.floor((SCREEN_W - 16 * 2 - 16) / 2);

export function PlaylistCard({
  playlist,
  onPress,
  width,
}: {
  playlist: Playlist;
  onPress: () => void;
  /** Omit in a horizontal strip; pass PLAYLIST_GRID_W in a grid. */
  width?: number;
}) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const covers = playlist.coverPosters ?? [];
  const w = width ?? RAIL_W;
  return (
    <TouchableOpacity
      // The trailing margin belongs to a strip, where it separates one card
      // from the next. A grid spaces its own columns, so there it is slack
      // that throws the row off centre.
      style={[styles.card, { width: w, marginRight: width === undefined ? 12 : 0 }]}
      onPress={onPress}
      activeOpacity={0.8}
    >
      <View style={[styles.coverGrid, { width: w, height: Math.round(w * COVER_RATIO) }]}>
        {[0, 1, 2, 3].map((i) => (
          covers[i] ? (
            <Image key={i} source={{ uri: covers[i] }} style={styles.coverCell} contentFit="cover" />
          ) : (
            <View key={i} style={[styles.coverCell, styles.coverPlaceholder]}>
              {i === 0 && covers.length === 0 && (
                <Ionicons name="film-outline" size={20} color={colors.iconFaint} />
              )}
            </View>
          )
        ))}
      </View>
      <View style={styles.info}>
        <Text style={styles.name} numberOfLines={1}>{playlist.name}</Text>
        <View style={styles.meta}>
          <Ionicons
            name={playlist.isPublic ? 'globe-outline' : 'lock-closed-outline'}
            size={11}
            color={colors.textFaint}
          />
          <Text style={styles.metaText}>{playlist.itemCount} {countNoun(playlist.itemCount)}</Text>
          {/* A list somebody invited you to edit, sitting in Mine alongside
              your own. Without this it reads as one of yours, and it is
              not — you cannot rename it, send it or delete it. */}
          {playlist.isCollaboration && (
            <View style={styles.sharedChip}>
              <Ionicons name="people" size={9} color={colors.primary} />
              <Text style={styles.sharedChipText}>Shared</Text>
            </View>
          )}
        </View>
        {playlist.ownerUsername ? (
          <Text style={styles.owner} numberOfLines={1}>by {playlist.ownerUsername}</Text>
        ) : null}
      </View>
    </TouchableOpacity>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  // Width and height are set by the component, from `width` — see
  // PLAYLIST_GRID_W.
  card: {},
  coverGrid: {
    borderRadius: 10, overflow: 'hidden',
    flexDirection: 'row', flexWrap: 'wrap',
  },
  coverCell: { width: '50%', height: '50%' },
  coverPlaceholder: { backgroundColor: c.surfaceAlt, alignItems: 'center', justifyContent: 'center' },
  info: { paddingTop: 8, paddingHorizontal: 2 },
  name: { fontSize: 13, fontFamily: 'Inter_600SemiBold', color: c.text, marginBottom: 3 },
  meta: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  metaText: { fontSize: 11, fontFamily: 'Inter_400Regular', color: c.textFaint },
  owner: { fontSize: 11, fontFamily: 'Inter_400Regular', color: c.textFaint, marginTop: 2 },
  sharedChip: {
    flexDirection: 'row', alignItems: 'center', gap: 2,
    paddingHorizontal: 5, paddingVertical: 1,
    borderRadius: 7, backgroundColor: c.primarySoft,
  },
  sharedChipText: { fontSize: 9, fontFamily: 'Inter_600SemiBold', color: c.primary },
});
