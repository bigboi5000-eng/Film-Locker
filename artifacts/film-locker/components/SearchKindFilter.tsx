/**
 * All / Films / TV, over a set of search results.
 *
 * Search returns both kinds now, and a title that exists as a film and as
 * a series returns both — so a query like "fargo" or "the office" comes
 * back with twenty rows where it used to come back with ten, and the one
 * being looked for is somewhere in the middle. The Kind filter in the
 * filter sheet can already express this, but that sheet is about a locker:
 * it is two taps away, it is not on Home at all, and reaching for it to
 * answer "I meant the series" is far more ceremony than the question
 * deserves.
 *
 * So this sits directly over the results, with the count on each chip. The
 * counts are the point as much as the filter is: they say what the mix
 * actually is before anything is narrowed, which is usually enough to stop
 * scrolling and tap the right one.
 *
 * Deliberately NOT hidden when a kind has no matches. A chip that appears
 * and vanishes as the query changes is a control that cannot be learned,
 * and "TV 0" is a useful answer to "is the series in here" — more useful
 * than an absent chip, which looks like the filter is broken.
 */
import React, { useMemo } from 'react';
import { View, TouchableOpacity, StyleSheet } from 'react-native';
import { Text } from '@/components/AppText';
import { asMediaType } from '@/hooks/useLockerTitles';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import type { Palette } from '@/constants/colors';
import type { MediaFilter } from '@/components/FilterBar';

/** Anything with a media type on it — a search row, a locker row, a card. */
interface HasMediaType {
  mediaType?: string | null;
}

/** Narrow a result set to one kind. Absent kind asks nothing. */
export function filterByKind<T extends HasMediaType>(
  items: T[],
  kind: MediaFilter | undefined,
): T[] {
  if (!kind) return items;
  return items.filter((i) => asMediaType(i.mediaType) === kind);
}

/** How many of each kind are in a result set. */
export function kindCounts(items: HasMediaType[]): { all: number; movie: number; tv: number } {
  let tv = 0;
  for (const i of items) if (asMediaType(i.mediaType) === 'tv') tv += 1;
  return { all: items.length, movie: items.length - tv, tv };
}

export function SearchKindFilter({
  items,
  value,
  onChange,
}: {
  /** The UNFILTERED results, so the counts describe the whole answer. */
  items: HasMediaType[];
  value: MediaFilter | undefined;
  onChange: (next: MediaFilter | undefined) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const counts = useMemo(() => kindCounts(items), [items]);

  const chips: { label: string; count: number; value: MediaFilter | undefined }[] = [
    { label: 'All', count: counts.all, value: undefined },
    { label: 'Films', count: counts.movie, value: 'movie' },
    { label: 'TV', count: counts.tv, value: 'tv' },
  ];

  return (
    <View style={styles.row}>
      {chips.map((c) => {
        const picked = value === c.value;
        return (
          <TouchableOpacity
            key={c.label}
            style={[styles.chip, picked && styles.chipPicked]}
            onPress={() => onChange(c.value)}
            activeOpacity={0.8}
            // A tall enough target without making the row tall, since this
            // sits between a heading and a list.
            hitSlop={{ top: 6, bottom: 6, left: 2, right: 2 }}
          >
            <Text style={[styles.chipText, picked && styles.chipTextPicked]}>
              {c.label}
            </Text>
            <Text style={[styles.chipCount, picked && styles.chipCountPicked]}>
              {c.count}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  row: {
    flexDirection: 'row',
    gap: 8,
    paddingBottom: 10,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.border,
    backgroundColor: c.surfaceSubtle,
  },
  chipPicked: {
    backgroundColor: c.primarySoft,
    borderColor: c.primary,
  },
  chipText: {
    fontSize: 13,
    fontFamily: 'Inter_500Medium',
    color: c.textMuted,
  },
  chipTextPicked: {
    fontFamily: 'Inter_600SemiBold',
    color: c.primary,
  },
  chipCount: {
    fontSize: 12,
    fontFamily: 'Inter_500Medium',
    color: c.textFaint,
  },
  chipCountPicked: { color: c.primary },
});
