import React from 'react';
import { TouchableOpacity, View, StyleSheet } from 'react-native';
import { Text } from '@/components/AppText';
import { Image } from 'expo-image';
import type { TmdbMovieCard } from '@workspace/api-client-react';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import { LockerBadge, MediaKindChip } from '@/components/LockerBadge';
import type { LockerStatus } from '@/hooks/useLockerTitles';
import type { Palette } from '@/constants/colors';

interface DiscoverCardProps {
  movie: TmdbMovieCard;
  onPress: (movie: TmdbMovieCard) => void;
  width: number;
  height: number;
  /**
   * Whether this film is already in the viewer's locker, and which half.
   *
   * Worth marking most precisely here, where you are being OFFERED a film
   * — a trending rail, a recommendation, someone else's playlist. It was
   * a watched tick alone, so a film sitting in the watchlist looked
   * identical to one never heard of.
   */
  lockerStatus?: LockerStatus;
}

export function DiscoverCard({ movie, onPress, width, height, lockerStatus }: DiscoverCardProps) {
  const styles = useThemedStyles(makeStyles);
  return (
    <TouchableOpacity
      style={[styles.card, { width, height }]}
      onPress={() => onPress(movie)}
      activeOpacity={0.85}
    >
      <Image
        source={{ uri: movie.posterUrl }}
        style={styles.poster}
        contentFit="cover"
        transition={250}
        placeholder={require('@/assets/images/icon.png')}
      />
      <View style={styles.overlay}>
        <View style={styles.metaContainer}>
          <Text style={styles.title} numberOfLines={2}>{movie.title}</Text>
          {/* One row, so the kind reads as part of the same line of
              metadata as the year instead of covering it. Rendered when
              either is present: a series with no first-air year still
              says what it is. */}
          {movie.releaseYear || movie.mediaType === 'tv' ? (
            <View style={styles.metaRow}>
              <MediaKindChip mediaType={movie.mediaType} />
              {movie.releaseYear ? (
                <Text style={styles.year}>{movie.releaseYear}</Text>
              ) : null}
            </View>
          ) : null}
        </View>
      </View>
      <LockerBadge status={lockerStatus ?? null} />
    </TouchableOpacity>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  // Deliberately identical to MovieCard's, so one film does not wear two
  // different ticks depending on which screen it turns up on.
  card: {
    borderRadius: 10,
    overflow: 'hidden',
    backgroundColor: c.surfaceAlt,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 6,
    elevation: 3,
  },
  poster: { width: '100%', height: '100%' },
  // Positioning only — no background here, so the dark scrim below sits
  // just behind the title/year text instead of tinting the whole poster.
  overlay: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: 'flex-end',
  },
  metaContainer: {
    padding: 8,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  title: {
    color: c.onColor,
    fontSize: 11,
    fontFamily: 'Inter_600SemiBold',
    lineHeight: 15,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 2,
  },
  year: {
    color: c.star,
    fontSize: 10,
    fontFamily: 'Inter_400Regular',
  },
});
