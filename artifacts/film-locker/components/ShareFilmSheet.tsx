/**
 * ShareFilmSheet
 *
 * Bottom sheet shown after the app processes a shared URL in dry-run mode.
 * Displays each identified film with poster/title, lets the user tap
 * "Add to Watchlist", and offers a "Return to [app]" action once done.
 */
import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { View, StyleSheet, Modal, TouchableOpacity, ScrollView, Dimensions, Platform, BackHandler, ActivityIndicator, Alert, KeyboardAvoidingView } from 'react-native';
import { Text, TextInput } from '@/components/AppText';
import { Image } from 'expo-image';
import * as Haptics from 'expo-haptics';
import { useQueryClient } from '@tanstack/react-query';
import { Ionicons } from '@expo/vector-icons';
import {
  useAddMovie,
  type Movie,
  useGetMyPlaylists,
  useCreatePlaylist,
  useAddPlaylistItem,
  useSearchMovies,
  getListMoviesQueryKey,
  getGetMyPlaylistsQueryKey,
  getSearchMoviesQueryKey,
  ApiError,
  type GeminiMovieMatch,
  type Playlist,
  type TmdbMovieCard,
} from '@workspace/api-client-react';
import { FilmDetailModal } from '@/components/FilmDetailModal';
import { countNoun } from '@/components/FilterBar';
import {
  countKinds,
  describeMatches,
  describeMatchesTitleCase,
} from '@/lib/describeMatches';
import { useColors } from '@/hooks/useColors';
import { useToast } from '@/components/ToastProvider';
import { useLockerByTitle, titleKey, asMediaType } from '@/hooks/useLockerTitles';
import { webInputReset } from '@/lib/webInputReset';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import type { Palette } from '@/constants/colors';

interface ShareFilmSheetProps {
  visible: boolean;
  /** Matches returned by the dry-run processLink call */
  matches: GeminiMovieMatch[];
  /** Suggested playlist name when the share was a curated/ranked list, e.g. "Top 10 Horror Films of All Time" */
  listTitle?: string | null;
  /**
   * The link these films were identified from, recorded against whatever is
   * saved so the film's page can offer a way back to it.
   *
   * Identification runs in dry-run mode, so nothing is written until this
   * sheet writes it — which means the ordinary add endpoints are the only
   * place a share's origin can be recorded, and they only know it if it is
   * handed to them. Null when the share was an image, or when the sheet was
   * opened from somewhere with no link behind it.
   */
  sourceUrl?: string | null;
  /**
   * Dismissed, with the number of films actually added. The import flow
   * needs that number: closing this sheet having saved nothing means "the
   * matches were wrong, let me try again", and closing it having saved
   * thirty means "I am finished". Callers that do not care pass a function
   * of no arguments, which is still assignable.
   */
  onClose: (addedCount: number) => void;
  /**
   * Offered beside Done as a small secondary button, when there is
   * somewhere to go back TO that is not the app.
   *
   * The import screen is the case: having added twenty films from one
   * paste, the next thing somebody wants is often to paste another list,
   * and Done takes them away from the only screen that can. onClose
   * cannot serve both — the import screen leaves for the app on a close
   * that saved something, which is right for Done and exactly wrong for
   * this.
   *
   * Absent on the share paths, where there is no second list to add and
   * the only sensible end is to go back where you came from.
   */
  onAddMore?: () => void;
  /**
   * Exit the app after the user is done — correct for the Android share-intent
   * flow, which should return to whatever app the user shared from. Pass
   * false when the sheet is opened from inside Film Locker itself (e.g. the
   * watchlist screen's paste-link box), where "done" should just dismiss the
   * sheet. Defaults to true to preserve the share-intent behavior.
   */
  exitAppOnReturn?: boolean;
}

const CONFIDENCE_THRESHOLD = 0.45;

/**
 * "This one was a guess", where the film was recognised rather than read.
 *
 * A misread TITLE fails loudly — it resolves to nothing on TMDB and gets
 * dropped. A misrecognised SCENE fails quietly: it comes back as a real
 * film, at a high confidence, because the model genuinely is confident,
 * and TMDB cannot tell because the title it produced does exist. It is
 * simply the wrong film.
 *
 * So the only honest thing to do is say which happened. Shown only for
 * imagery — a title that was printed in the picture needs no caveat, and
 * putting one on everything teaches people to ignore it.
 */
function RecognisedNote({ match }: { match: GeminiMovieMatch }) {
  const colors = useColors();
  if (match.identified_from !== 'imagery') return null;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4 }}>
      <Ionicons name="eye-outline" size={12} color={colors.mutedForeground} />
      <Text
        style={{
          flex: 1,
          fontSize: 11,
          fontFamily: 'Inter_400Regular',
          color: colors.mutedForeground,
        }}
      >
        Recognised from the picture, not read from it — worth a check
      </Text>
    </View>
  );
}
/**
 * What the post itself says that contradicts the match.
 *
 * Distinct from RecognisedNote above, and louder, because it is a
 * different kind of statement. That one is a standing caution about HOW
 * a film was identified; this one is evidence, quoted from the caption
 * or the comments — the post saying outright that what it shows is
 * AI-generated, fan-made, a concept, or not a film that exists.
 *
 * The case it was built for: an AI trailer captioned "this would be the
 * best trailer ever", recognised from its imagery as Godzilla. The title
 * resolves at TMDB, the confidence is high, and nothing after
 * identification can tell it is wrong — but the comments underneath said
 * so plainly, and had already been fetched and discarded.
 *
 * It does not hide or drop the match. The film is still listed and still
 * tickable; it simply arrives UNTICKED, so saving it is a decision
 * rather than a default.
 */
function CaveatNote({ match }: { match: GeminiMovieMatch }) {
  const colors = useColors();
  if (!match.caveat) return null;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 4, marginTop: 4 }}>
      <Ionicons name="alert-circle-outline" size={12} color={colors.star} style={{ marginTop: 1 }} />
      <Text
        style={{
          flex: 1,
          fontSize: 11,
          fontFamily: 'Inter_500Medium',
          color: colors.star,
        }}
      >
        {match.caveat}
      </Text>
    </View>
  );
}

/**
 * What to say about a film the viewer already has.
 *
 * Identifying a film from a post or a photo said nothing about whether it
 * was already yours — the card offered "Add to Watchlist" for something
 * sitting in your watchlist, and adding it again did nothing visible,
 * because the server treats a duplicate as a no-op. The honest answer is
 * that there is nothing to add and somewhere to go instead.
 *
 * Null when the film is not in the locker, so the caller can fall through
 * to its normal Add button.
 */
function alreadyThereLabel(saved: Movie | undefined): string | null {
  if (!saved) return null;
  return saved.isWatched ? 'Already in your watched list' : 'Already in your watchlist';
}

const { height: SCREEN_H } = Dimensions.get('window');

/** Single film card inside the sheet */
function FilmCard({
  match,
  onAdded,
  onNotAMatch,
  onOpenFilm,
  sourceUrl,
}: {
  match: GeminiMovieMatch;
  onAdded: () => void;
  onNotAMatch?: () => void;
  onOpenFilm?: (match: GeminiMovieMatch) => void;
  sourceUrl?: string | null;
}) {
  const cardStyles = useThemedStyles(makeCardStyles);
  const colors = useColors();
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const { mutateAsync: addMovie, isPending } = useAddMovie();
  const [added, setAdded] = useState(false);

  // The viewer's own row for this film, if they have it. Shared query, so
  // this is a cache read wherever the locker has already loaded.
  const locker = useLockerByTitle();
  const savedMovie = match.tmdb_id != null ? locker.get(titleKey({ tmdbId: match.tmdb_id, mediaType: match.media_type })) : undefined;
  // `added` wins: it is this session's action, and the refetch behind it
  // may not have landed yet.
  const alreadyThere = !added ? alreadyThereLabel(savedMovie) : null;

  const handleAdd = useCallback(async () => {
    if (!match.tmdb_id || added || isPending) return;
    try {
      await addMovie({
        data: {
          tmdbId: match.tmdb_id,
          mediaType: asMediaType(match.media_type),
          title: match.title ?? match.movie_title,
          releaseYear: match.release_year,
          posterUrl: match.poster_url ?? '',
          overview: match.overview ?? '',
          sourceUrl,
        },
      });
      await queryClient.invalidateQueries({ queryKey: getListMoviesQueryKey() });
      if (Platform.OS !== 'web') {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
      setAdded(true);
      onAdded();
    } catch {
      showToast({ title: 'Could not add film', subtitle: 'Check your connection and try again.', variant: 'error' });
    }
  }, [match, added, isPending, addMovie, queryClient, showToast, onAdded]);

  const displayTitle = match.title ?? match.movie_title;
  const posterUri = match.poster_url;

  return (
    <View style={[cardStyles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
      {/* Poster — opens the full sheet, so a matched film can be looked at
          before it is added rather than only after. */}
      {posterUri ? (
        <TouchableOpacity
          onPress={() => onOpenFilm?.(match)}
          disabled={!onOpenFilm || !match.tmdb_id}
          activeOpacity={0.8}
        >
          <Image
            source={{ uri: posterUri }}
            style={cardStyles.poster}
            contentFit="cover"
            transition={200}
            placeholder={require('@/assets/images/icon.png')}
          />
        </TouchableOpacity>
      ) : (
        <View style={[cardStyles.poster, cardStyles.posterFallback, { backgroundColor: colors.secondary }]}>
          <Text style={{ fontSize: 28 }}>🎬</Text>
        </View>
      )}

      {/* Info */}
      <View style={cardStyles.info}>
        {/* Title and year open the sheet too. Kept as its own touchable so
            the Add button below kicks off adding, not opening. */}
        <TouchableOpacity
          onPress={() => onOpenFilm?.(match)}
          disabled={!onOpenFilm || !match.tmdb_id}
          activeOpacity={0.7}
        >
          <Text style={[cardStyles.title, { color: colors.foreground }]} numberOfLines={2}>
            {displayTitle}
          </Text>
          {match.release_year ? (
            <Text style={[cardStyles.year, { color: colors.primary }]}>
              {match.release_year}
            </Text>
          ) : null}
        </TouchableOpacity>
        <RecognisedNote match={match} />
        <CaveatNote match={match} />
        {match.overview ? (
          <Text style={[cardStyles.overview, { color: colors.mutedForeground }]} numberOfLines={3}>
            {match.overview}
          </Text>
        ) : null}

        {/* Add button, or a way to the film when it is already yours */}
        {alreadyThere ? (
          <View style={cardStyles.alreadyBlock}>
            <View style={cardStyles.addedRow}>
              <Ionicons name="checkmark-circle" size={18} color={colors.success} />
              <Text style={[cardStyles.addedText, { color: colors.success }]}>{alreadyThere}</Text>
            </View>
            <TouchableOpacity
              style={[cardStyles.goBtn, { borderColor: colors.primary }]}
              onPress={() => onOpenFilm?.(match)}
              disabled={!onOpenFilm || !match.tmdb_id}
              activeOpacity={0.8}
            >
              <Text style={[cardStyles.goBtnText, { color: colors.primary }]}>Go to film</Text>
              <Ionicons name="chevron-forward" size={14} color={colors.primary} />
            </TouchableOpacity>
          </View>
        ) : added ? (
          <View style={cardStyles.addedRow}>
            <Ionicons name="checkmark-circle" size={18} color={colors.success} />
            <Text style={cardStyles.addedText}>Added to Watchlist</Text>
          </View>
        ) : (
          <>
            <TouchableOpacity
              style={[cardStyles.addBtn, { backgroundColor: colors.primary }]}
              onPress={handleAdd}
              disabled={isPending || !match.tmdb_id}
              activeOpacity={0.8}
            >
              {isPending ? (
                <ActivityIndicator color={colors.onColor} size="small" />
              ) : (
                <>
                  <Ionicons name="bookmark-outline" size={16} color={colors.onColor} style={{ marginRight: 6 }} />
                  <Text style={cardStyles.addBtnText}>Add to Watchlist</Text>
                </>
              )}
            </TouchableOpacity>

            {/* Wrong film? Swap it before adding, rather than adding the
                wrong one and having to undo it in the watchlist. */}
            {onNotAMatch && (
              <TouchableOpacity onPress={onNotAMatch} hitSlop={6} style={cardStyles.notAMatchBtn}>
                <Text style={[cardStyles.notAMatchText, { color: colors.mutedForeground }]}>
                  Not a match?
                </Text>
              </TouchableOpacity>
            )}
          </>
        )}
      </View>
    </View>
  );
}

const makeCardStyles = (c: Palette) => StyleSheet.create({
  card: {
    flexDirection: 'row',
    borderRadius: 14,
    borderWidth: 1,
    padding: 12,
    marginBottom: 12,
    gap: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 6,
    elevation: 2,
  },
  poster: { width: 70, height: 105, borderRadius: 8, flexShrink: 0 },
  posterFallback: { alignItems: 'center', justifyContent: 'center' },
  info: { flex: 1 },
  title: {
    fontSize: 15,
    fontFamily: 'Inter_700Bold',
    lineHeight: 20,
    marginBottom: 3,
  },
  year: {
    fontSize: 13,
    fontFamily: 'Inter_600SemiBold',
    marginBottom: 6,
  },
  overview: {
    fontSize: 12,
    fontFamily: 'Inter_400Regular',
    lineHeight: 17,
    marginBottom: 10,
  },
  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 12,
    alignSelf: 'flex-start',
  },
  addBtnText: {
    color: c.onColor,
    fontSize: 13,
    fontFamily: 'Inter_600SemiBold',
  },
  notAMatchBtn: { alignSelf: 'flex-start', marginTop: 8, paddingVertical: 2 },
  notAMatchText: {
    fontSize: 12,
    fontFamily: 'Inter_500Medium',
    textDecorationLine: 'underline',
  },
  addedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 4,
  },
  addedText: {
    fontSize: 13,
    fontFamily: 'Inter_600SemiBold',
    color: c.success,
  },
  alreadyBlock: { marginTop: 4, gap: 8, alignItems: 'flex-start' },
  goBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    paddingHorizontal: 12, paddingVertical: 7,
    borderRadius: 8, borderWidth: 1,
  },
  goBtnText: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
});

// ── Film selection row (checklist shown before choosing a destination) ───────

function FilmSelectRow({
  match,
  selected,
  onToggle,
  onNotAMatch,
  onOpenFilm,
}: {
  match: GeminiMovieMatch;
  selected: boolean;
  onToggle: () => void;
  onNotAMatch?: () => void;
  onOpenFilm?: (match: GeminiMovieMatch) => void;
}) {
  const selectStyles = useThemedStyles(makeSelectStyles);
  const colors = useColors();
  const displayTitle = match.title ?? match.movie_title;
  const locker = useLockerByTitle();
  const alreadyThere = alreadyThereLabel(
    match.tmdb_id != null ? locker.get(titleKey({ tmdbId: match.tmdb_id, mediaType: match.media_type })) : undefined
  );

  return (
    <TouchableOpacity
      style={[selectStyles.row, { borderColor: colors.border }]}
      onPress={onToggle}
      activeOpacity={0.75}
    >
      {match.poster_url ? (
        <Image
          source={{ uri: match.poster_url }}
          style={selectStyles.poster}
          contentFit="cover"
          transition={200}
          placeholder={require('@/assets/images/icon.png')}
        />
      ) : (
        <View style={[selectStyles.poster, selectStyles.posterFallback, { backgroundColor: colors.secondary }]}>
          <Text style={{ fontSize: 18 }}>🎬</Text>
        </View>
      )}
      <View style={selectStyles.info}>
        <Text style={[selectStyles.title, { color: colors.foreground }]} numberOfLines={1}>
          {displayTitle}
        </Text>
        {match.release_year ? (
          <Text style={[selectStyles.year, { color: colors.mutedForeground }]}>{match.release_year}</Text>
        ) : null}
        {/* Why this one starts unticked. Without it the row looks like an
            oversight, and ticking it again would add nothing — the server
            treats a duplicate as a no-op. Details, beside it, is the way
            to the film. */}
        {alreadyThere ? (
          <View style={selectStyles.alreadyRow}>
            <Ionicons name="checkmark-circle" size={12} color={colors.success} />
            <Text style={[selectStyles.alreadyText, { color: colors.success }]} numberOfLines={1}>
              {alreadyThere}
            </Text>
          </View>
        ) : null}
        <RecognisedNote match={match} />
        <CaveatNote match={match} />
        {/* The row itself toggles the checkbox, so opening the film needs
            its own target rather than the poster — a tap meant for
            selection must never open a sheet instead. */}
        <View style={selectStyles.linkRow}>
          {onOpenFilm && match.tmdb_id ? (
            <TouchableOpacity onPress={() => onOpenFilm(match)} hitSlop={6} style={selectStyles.notAMatchBtn}>
              <Text style={[selectStyles.notAMatchText, { color: colors.primary }]}>
                {alreadyThere ? 'Go to film' : 'Details'}
              </Text>
            </TouchableOpacity>
          ) : null}
          {onNotAMatch && (
            <TouchableOpacity onPress={onNotAMatch} hitSlop={6} style={selectStyles.notAMatchBtn}>
              <Text style={[selectStyles.notAMatchText, { color: colors.mutedForeground }]}>Not a match?</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
      <Ionicons
        name={selected ? 'checkbox' : 'square-outline'}
        size={24}
        color={selected ? colors.primary : colors.mutedForeground}
      />
    </TouchableOpacity>
  );
}

const makeSelectStyles = (c: Palette) => StyleSheet.create({
  alreadyRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 },
  alreadyText: { fontSize: 11, fontFamily: 'Inter_600SemiBold' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 8,
    paddingHorizontal: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  poster: { width: 40, height: 58, borderRadius: 6, flexShrink: 0 },
  posterFallback: { alignItems: 'center', justifyContent: 'center' },
  info: { flex: 1 },
  title: { fontSize: 14, fontFamily: 'Inter_600SemiBold' },
  year: { fontSize: 12, fontFamily: 'Inter_400Regular', marginTop: 1 },
  notAMatchBtn: { alignSelf: 'flex-start', marginTop: 3, paddingVertical: 2 },
  linkRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  notAMatchText: {
    fontSize: 11,
    fontFamily: 'Inter_500Medium',
    textDecorationLine: 'underline',
  },
});

// ── Bulk add panel (playlist / watchlist / both) — acts on the selected set ──

type BulkAddMode = 'playlist' | 'watchlist' | 'both';

/**
 * How many add-requests to have in flight at once during a bulk add.
 * Enough that the wait stops scaling with list length, capped so a long
 * countdown ("Top 50…") doesn't open fifty sockets at once from a phone.
 */
const BULK_ADD_CONCURRENCY = 6;

/** Runs `fn` over `items` with at most `limit` in flight; order is irrelevant here. */
async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await fn(items[i]);
      }
    })
  );

  return results;
}

function BulkAddPanel({
  candidates,
  mode,
  initialName,
  sourceUrl,
  onDone,
  doneLabel,
  doneIcon,
  onAddMore,
}: {
  /** Already the user-selected subset — not the full match list. */
  candidates: GeminiMovieMatch[];
  mode: BulkAddMode;
  /** Prefills the "new playlist" name input, e.g. a detected list_title. */
  initialName?: string | null;
  /** The link these films came from, recorded on whatever is saved. */
  sourceUrl?: string | null;
  onDone: () => void;
  /**
   * What the button at the end says — "Return to previous app" when the
   * sheet was opened by a share from elsewhere, "Done" when it was not.
   * The parent decides, because it is what knows how the sheet opened.
   */
  doneLabel: string;
  /** Which way that button's arrow points — see the parent's doneIcon. */
  doneIcon: 'arrow-back' | 'arrow-forward';
  /** Shown beside Done when the caller has somewhere to add more from. */
  onAddMore?: (() => void) | undefined;
}) {
  const colors = useColors();
  const ppStyles = useThemedStyles(makePpStyles);
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const { data } = useGetMyPlaylists({
    query: { queryKey: getGetMyPlaylistsQueryKey() },
  });
  const { mutateAsync: createPlaylist, isPending: creating } = useCreatePlaylist();
  const { mutateAsync: addItem } = useAddPlaylistItem();
  const { mutateAsync: addMovie } = useAddMovie();

  const alsoAddToWatchlist = mode === 'both';

  const [newName, setNewName] = useState(initialName ?? '');
  const [addingTo, setAddingTo] = useState<number | 'watchlist' | null>(mode === 'watchlist' ? 'watchlist' : null);
  const [done, setDone] = useState(false);

  const playlists = data?.playlists ?? [];

  // Films are added concurrently rather than one awaited request at a time:
  // a ten-film list was ten sequential round trips from the phone, so the
  // wait grew with the length of the list for no reason — each add is
  // independent, and the server tolerates them arriving in any order.
  const addAllToWatchlistOnly = useCallback(async () => {
    const addable = candidates.filter((m) => m.tmdb_id);

    const results = await mapWithLimit(addable, BULK_ADD_CONCURRENCY, async (m) => {
      try {
        await addMovie({
          data: {
            tmdbId: m.tmdb_id!,
            mediaType: asMediaType(m.media_type),
            title: m.title ?? m.movie_title,
            releaseYear: m.release_year,
            posterUrl: m.poster_url ?? '',
            overview: m.overview ?? '',
            sourceUrl,
          },
        });
        return true;
      } catch { return false; /* already in watchlist — skip */ }
    });
    const added = results.filter(Boolean).length;

    await queryClient.invalidateQueries({ queryKey: getListMoviesQueryKey() });
    setAddingTo(null);
    setDone(true);
    showToast({ title: `Added ${added} film${added !== 1 ? 's' : ''} to watchlist`, variant: 'success' });
  }, [candidates, addMovie, queryClient, showToast]);

  // Watchlist-only mode has no destination to pick — run immediately.
  useEffect(() => {
    if (mode === 'watchlist') {
      addAllToWatchlistOnly();
    }
    // Intentionally run once on mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const addAllToPlaylist = useCallback(async (playlistId: number) => {
    setAddingTo(playlistId);
    const addable = candidates.filter((m) => m.tmdb_id);

    // Concurrent for the same reason as addAllToWatchlistOnly above — and in
    // "both" mode each film's two writes go together, so a film's playlist
    // and watchlist entries still can't end up half-done independently.
    const results = await mapWithLimit(addable, BULK_ADD_CONCURRENCY, async (m) => {
      let addedToPlaylist = false;
      try {
        await addItem({
          id: playlistId,
          data: {
            tmdbId: m.tmdb_id!,
            mediaType: asMediaType(m.media_type),
            filmTitle: m.title ?? m.movie_title,
            posterUrl: m.poster_url ?? '',
            // On the item, not just on the locker film: a playlist is
            // usually built WITHOUT adding the films to the watchlist, and
            // then there is no locker row to carry it.
            sourceUrl,
          },
        });
        addedToPlaylist = true;
      } catch { /* already in playlist — skip */ }

      if (alsoAddToWatchlist) {
        try {
          await addMovie({
            data: {
              tmdbId: m.tmdb_id!,
              mediaType: asMediaType(m.media_type),
              title: m.title ?? m.movie_title,
              releaseYear: m.release_year,
              posterUrl: m.poster_url ?? '',
              overview: m.overview ?? '',
              sourceUrl,
            },
          });
        } catch { /* already in watchlist — skip */ }
      }

      return addedToPlaylist;
    });
    const added = results.filter(Boolean).length;

    await queryClient.invalidateQueries({ queryKey: getGetMyPlaylistsQueryKey() });
    if (alsoAddToWatchlist) {
      await queryClient.invalidateQueries({ queryKey: getListMoviesQueryKey() });
    }
    setAddingTo(null);
    setDone(true);
    const summary = alsoAddToWatchlist
      ? `Added ${added} film${added !== 1 ? 's' : ''} to playlist and watchlist`
      : `Added ${added} film${added !== 1 ? 's' : ''} to playlist`;
    showToast({ title: summary, variant: 'success' });
  }, [candidates, addItem, addMovie, alsoAddToWatchlist, queryClient, showToast]);

  const handleCreateAndAdd = useCallback(async () => {
    const name = newName.trim();
    if (!name) return;
    try {
      const pl = await createPlaylist({ data: { name, isPublic: false } }) as Playlist;
      await addAllToPlaylist(pl.id);
    } catch (err) {
      const detail = err instanceof ApiError ? (err.data as { error?: string } | null)?.error : undefined;
      showToast({ title: 'Could not create playlist', subtitle: detail, variant: 'error' });
    }
  }, [newName, createPlaylist, addAllToPlaylist, showToast]);

  if (mode === 'watchlist') {
    return (
      <View style={ppStyles.doneWrap}>
        {done ? (
          <>
            <Ionicons name="checkmark-circle" size={44} color={colors.success} />
            <Text style={ppStyles.doneText}>Films added to watchlist!</Text>
            {/* The same explicit button the per-film flow ends on.
                Both of these completions used to call onDone on a 1.2s
                timer instead — which on a share from another app means
                BackHandler.exitApp(), so the app closed itself a moment
                after saying it had saved, with nothing to read and no
                say in it. Adding films one at a time never did that, so
                the two halves of the same sheet behaved differently. */}
            <TouchableOpacity
              style={[ppStyles.doneBtn, { backgroundColor: colors.success }]}
              onPress={onDone}
              activeOpacity={0.85}
            >
              <Ionicons name={doneIcon} size={18} color={colors.onColor} style={{ marginRight: 8 }} />
              <Text style={ppStyles.doneBtnText}>{doneLabel}</Text>
            </TouchableOpacity>
            {onAddMore ? (
              <TouchableOpacity onPress={onAddMore} activeOpacity={0.7} style={ppStyles.addMoreBtn}>
                <Ionicons name="add" size={16} color={colors.primary} />
                <Text style={ppStyles.addMoreText}>Add more</Text>
              </TouchableOpacity>
            ) : null}
          </>
        ) : (
          <>
            <ActivityIndicator size="large" color={colors.primary} />
            <Text style={ppStyles.doneText}>Adding {candidates.length} {countNoun(candidates.length)} to watchlist…</Text>
          </>
        )}
      </View>
    );
  }

  if (done) {
    return (
      <View style={ppStyles.doneWrap}>
        <Ionicons name="checkmark-circle" size={44} color={colors.success} />
        <Text style={ppStyles.doneText}>
          {alsoAddToWatchlist ? 'Films added to playlist and watchlist!' : 'Films added to playlist!'}
        </Text>
            {/* The same explicit button the per-film flow ends on.
                Both of these completions used to call onDone on a 1.2s
                timer instead — which on a share from another app means
                BackHandler.exitApp(), so the app closed itself a moment
                after saying it had saved, with nothing to read and no
                say in it. Adding films one at a time never did that, so
                the two halves of the same sheet behaved differently. */}
            <TouchableOpacity
              style={[ppStyles.doneBtn, { backgroundColor: colors.success }]}
              onPress={onDone}
              activeOpacity={0.85}
            >
              <Ionicons name={doneIcon} size={18} color={colors.onColor} style={{ marginRight: 8 }} />
              <Text style={ppStyles.doneBtnText}>{doneLabel}</Text>
            </TouchableOpacity>
            {onAddMore ? (
              <TouchableOpacity onPress={onAddMore} activeOpacity={0.7} style={ppStyles.addMoreBtn}>
                <Ionicons name="add" size={16} color={colors.primary} />
                <Text style={ppStyles.addMoreText}>Add more</Text>
              </TouchableOpacity>
            ) : null}
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={ppStyles.root} keyboardShouldPersistTaps="handled">
      <Text style={ppStyles.heading}>{alsoAddToWatchlist ? 'Save to playlist + watchlist' : 'Save to a playlist'}</Text>
      <Text style={ppStyles.sub}>{candidates.length} {countNoun(candidates.length)} will be added</Text>

      {/* Existing playlists — tap to add the selected films straight in */}
      {playlists.length > 0 && (
        <>
          <Text style={ppStyles.sectionLabel}>ADD TO EXISTING</Text>
          {playlists.map((pl) => (
            <TouchableOpacity
              key={pl.id}
              style={ppStyles.plRow}
              onPress={() => addAllToPlaylist(pl.id)}
              disabled={addingTo !== null}
              activeOpacity={0.75}
            >
              <View style={ppStyles.plIcon}>
                <Ionicons name={pl.isPublic ? 'globe-outline' : 'lock-closed-outline'} size={16} color={colors.textMuted} />
              </View>
              <View style={ppStyles.plInfo}>
                <Text style={ppStyles.plName}>{pl.name}</Text>
                <Text style={ppStyles.plCount}>{pl.itemCount} {countNoun(pl.itemCount)}</Text>
              </View>
              {addingTo === pl.id ? (
                <ActivityIndicator size="small" color={colors.primary} />
              ) : (
                <Ionicons name="add-circle-outline" size={22} color={colors.primary} />
              )}
            </TouchableOpacity>
          ))}
        </>
      )}

      {/* Create new — always visible, prefilled from the detected list title
          (e.g. "Best Feel Good Movies") when there is one, but always editable. */}
      <Text style={ppStyles.sectionLabel}>{playlists.length > 0 ? 'OR CREATE NEW' : 'NEW PLAYLIST'}</Text>
      <View style={ppStyles.newRow}>
        <TextInput
          style={ppStyles.newInput}
          value={newName}
          onChangeText={setNewName}
          placeholder="New playlist name…"
          placeholderTextColor={colors.textFaint}
          maxLength={100}
          returnKeyType="done"
          onSubmitEditing={handleCreateAndAdd}
        />
        <TouchableOpacity
          style={ppStyles.newCreate}
          onPress={handleCreateAndAdd}
          disabled={!newName.trim() || creating || addingTo !== null}
          activeOpacity={0.8}
        >
          {creating ? <ActivityIndicator size="small" color={colors.onColor} /> : <Text style={ppStyles.newCreateText}>Create</Text>}
        </TouchableOpacity>
      </View>
    </ScrollView>
  );
}

const makePpStyles = (c: Palette) => StyleSheet.create({
  root: { padding: 16 },
  heading: { fontSize: 16, fontFamily: 'Inter_700Bold', color: c.text, marginBottom: 4 },
  sub: { fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textFaint, marginBottom: 16 },
  plRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: c.surfaceAlt,
  },
  plIcon: { width: 36, height: 36, borderRadius: 8, backgroundColor: c.surfaceSubtle, alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  plInfo: { flex: 1 },
  plName: { fontSize: 15, fontFamily: 'Inter_500Medium', color: c.text },
  plCount: { fontSize: 12, fontFamily: 'Inter_400Regular', color: c.textFaint },
  sectionLabel: {
    fontSize: 11, fontFamily: 'Inter_600SemiBold', color: c.textFaint,
    letterSpacing: 0.8, marginTop: 16, marginBottom: 4,
  },
  newRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 },
  newInput: {
    flex: 1, height: 40, paddingHorizontal: 12,
    backgroundColor: c.surfaceSubtle, borderRadius: 8, borderWidth: 1, borderColor: c.border,
    fontSize: 14, fontFamily: 'Inter_400Regular', color: c.text,
    ...webInputReset,
  },
  newCreate: { backgroundColor: c.primary, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 8 },
  newCreateText: { fontSize: 13, fontFamily: 'Inter_600SemiBold', color: c.onColor },
  doneWrap: { alignItems: 'center', justifyContent: 'center', paddingVertical: 48, gap: 12 },
  doneText: { fontSize: 16, fontFamily: 'Inter_600SemiBold', color: c.text },
  // Matches the footer button the per-film flow ends on, so finishing a
  // share looks the same whichever way the films were saved.
  doneBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    paddingHorizontal: 24,
    borderRadius: 12,
    marginTop: 8,
  },
  doneBtnText: { fontSize: 15, fontFamily: 'Inter_600SemiBold', color: c.onColor },
  /* Deliberately quiet, and below Done rather than beside it: the common
     ending is to go on into the app, and a second equal-weight button
     turns one obvious action into a choice between two. */
  addMoreBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: 6, paddingVertical: 10, marginTop: 4,
  },
  addMoreText: { fontSize: 14, fontFamily: 'Inter_500Medium', color: c.primary },

});

// ── Crash fallback ────────────────────────────────────────────────────────────
// Renders inside the sheet if anything below throws during render, instead of
// leaving the Modal's dark backdrop on screen with nothing on top of it (the
// "grey screen, nothing happens" report). Surfaces the actual error message
// on-screen so a report of this includes the real cause, not just a screenshot
// of a blank overlay.

/**
 * Above this many films, the sheet stops asking you to confirm each one.
 *
 * A checklist is the right control for five films and the wrong one for
 * nine hundred: nobody audits nine hundred checkboxes, and the list is a
 * plain mapped ScrollView, so every row is mounted at once and the sheet
 * stops responding long before anyone reaches the bottom.
 *
 * Forty-five is past any list somebody would actually read through and well
 * short of where the rendering suffers.
 */
const LARGE_LIST_THRESHOLD = 45;

/**
 * What a big share offers instead of a checklist.
 *
 * Playlists only, deliberately. Nine hundred films in a watchlist is not a
 * watchlist any more — the thing it is for, "what shall I watch next", does
 * not survive being nine hundred items long. A list that size is a
 * reference, and a playlist is where a reference belongs. It can still be
 * pruned afterwards, on a screen built for it.
 *
 * The shortfall is stated rather than hidden. "900 films identified out of
 * 1000" is the honest headline, and the hundred that were named but could
 * not be matched are listed on request — otherwise they vanish with nothing
 * to show they were ever there.
 */
function LargeListPanel({
  identified,
  unidentified,
  listTitle,
  sourceUrl,
  onDone,
  doneLabel,
  doneIcon,
  onAddMore,
}: {
  identified: GeminiMovieMatch[];
  unidentified: GeminiMovieMatch[];
  listTitle?: string | null;
  sourceUrl?: string | null;
  onDone: () => void;
  /**
   * What the button at the end says — "Return to previous app" when the
   * sheet was opened by a share from elsewhere, "Done" when it was not.
   * The parent decides, because it is what knows how the sheet opened.
   */
  doneLabel: string;
  /** Which way that button's arrow points — see the parent's doneIcon. */
  doneIcon: 'arrow-back' | 'arrow-forward';
  /** Shown beside Done when the caller has somewhere to add more from. */
  onAddMore?: (() => void) | undefined;
}) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const llStyles = useThemedStyles(makeLargeListStyles);
  const [saving, setSaving] = useState(false);
  const [showMissing, setShowMissing] = useState(false);

  const total = identified.length + unidentified.length;
  const posters = identified.filter((m) => m.poster_url).slice(0, 12);

  if (saving) {
    return (
      <BulkAddPanel
        candidates={identified}
        mode="playlist"
        initialName={listTitle}
        sourceUrl={sourceUrl}
        onDone={onDone}
        doneLabel={doneLabel}
        doneIcon={doneIcon}
        onAddMore={onAddMore}
      />
    );
  }

  return (
    <>
      <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={styles.scrollContent}>
        <Text style={llStyles.headline}>
          {describeMatches(countKinds(identified))} identified
          {total > identified.length ? ` out of ${total}` : ''}
        </Text>
        {listTitle ? <Text style={llStyles.listName} numberOfLines={2}>{listTitle}</Text> : null}

        {/* A wall rather than a list: at this size the point is "that looks
            like the right set of films", which posters answer at a glance
            and nine hundred titles do not. */}
        <View style={llStyles.wall}>
          {posters.map((m, i) => (
            <Image
              key={`${m.tmdb_id ?? m.movie_title}-${i}`}
              source={{ uri: m.poster_url! }}
              style={llStyles.wallPoster}
              contentFit="cover"
            />
          ))}
          {identified.length > posters.length ? (
            <View style={[llStyles.wallPoster, llStyles.wallMore]}>
              <Text style={llStyles.wallMoreText}>+{identified.length - posters.length}</Text>
            </View>
          ) : null}
        </View>

        <Text style={llStyles.explain}>
          A list this long goes to a playlist rather than your watchlist — you
          can prune it there.
        </Text>

        {unidentified.length > 0 ? (
          <View style={llStyles.missingBlock}>
            <TouchableOpacity
              onPress={() => setShowMissing((v) => !v)}
              style={llStyles.missingHeader}
              activeOpacity={0.7}
            >
              <Ionicons
                name={showMissing ? 'chevron-down' : 'chevron-forward'}
                size={14}
                color={colors.textMuted}
              />
              <Text style={llStyles.missingHeaderText}>
                {unidentified.length} couldn&apos;t be matched
              </Text>
            </TouchableOpacity>
            {showMissing ? (
              <View style={llStyles.missingList}>
                {unidentified.map((m, i) => (
                  <Text key={`${m.movie_title}-${i}`} style={llStyles.missingItem} numberOfLines={1}>
                    {m.movie_title}
                    {m.release_year ? ` (${m.release_year})` : ''}
                  </Text>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </ScrollView>

      <View style={[styles.footer, { borderTopColor: colors.border }]}>
        <TouchableOpacity
          style={llStyles.saveBtn}
          onPress={() => setSaving(true)}
          disabled={identified.length === 0}
          activeOpacity={0.85}
        >
          <Ionicons name="albums-outline" size={16} color={colors.onColor} />
          <Text style={llStyles.saveBtnText}>Save as a playlist</Text>
        </TouchableOpacity>
      </View>
    </>
  );
}

const makeLargeListStyles = (c: Palette) => StyleSheet.create({
  headline: { fontSize: 19, fontFamily: 'Inter_700Bold', color: c.text, marginBottom: 2 },
  listName: { fontSize: 14, fontFamily: 'Inter_400Regular', color: c.textMuted, marginBottom: 14 },
  wall: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 14 },
  wallPoster: { width: 54, height: 81, borderRadius: 5, backgroundColor: c.surfaceAlt },
  wallMore: { alignItems: 'center', justifyContent: 'center' },
  wallMoreText: { fontSize: 13, fontFamily: 'Inter_700Bold', color: c.textMuted },
  explain: { fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textMuted, lineHeight: 19 },
  missingBlock: { marginTop: 16, borderTopWidth: 1, borderTopColor: c.borderSubtle, paddingTop: 12 },
  missingHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  missingHeaderText: { fontSize: 13, fontFamily: 'Inter_500Medium', color: c.textMuted },
  missingList: { marginTop: 8, gap: 4 },
  missingItem: { fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textFaint },
  saveBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: c.primary, borderRadius: 12, paddingVertical: 14,
  },
  saveBtnText: { fontSize: 15, fontFamily: 'Inter_600SemiBold', color: c.onColor },
});

function SheetCrashFallback({ error, onClose }: { error: Error; onClose: () => void }) {
  const colors = useColors();
  const crashStyles = useThemedStyles(makeCrashStyles);
  return (
    <View style={crashStyles.wrap}>
      <Ionicons name="warning-outline" size={40} color={colors.destructiveStrong} />
      <Text style={crashStyles.title}>Couldn't show these results</Text>
      <Text style={crashStyles.message} selectable>
        {error.message || 'Unknown error'}
      </Text>
      <TouchableOpacity style={crashStyles.closeBtn} onPress={onClose} activeOpacity={0.85}>
        <Text style={crashStyles.closeBtnText}>Close</Text>
      </TouchableOpacity>
    </View>
  );
}

const makeCrashStyles = (c: Palette) => StyleSheet.create({
  wrap: { alignItems: 'center', justifyContent: 'center', paddingVertical: 48, paddingHorizontal: 24, gap: 10 },
  title: { fontSize: 16, fontFamily: 'Inter_700Bold', color: c.text, textAlign: 'center' },
  message: { fontSize: 12, fontFamily: 'Inter_400Regular', color: c.textMuted, textAlign: 'center' },
  closeBtn: { marginTop: 8, backgroundColor: c.destructive, borderRadius: 10, paddingVertical: 12, paddingHorizontal: 24 },
  closeBtnText: { color: c.onColor, fontSize: 14, fontFamily: 'Inter_600SemiBold' },
});

// ── Manual search ───────────────────────────────────────────────────────────
// Serves two jobs, since they're the same interaction:
//   • nothing was identified at all — type the title yourself rather than the
//     flow being a dead end
//   • a film was identified but matched to the wrong entry — pass onPicked to
//     hand the chosen film back to the caller instead of adding it here
// With no onPicked, results add straight to the watchlist.

function ManualFilmSearch({
  initialQuery = '',
  onPicked,
}: {
  initialQuery?: string;
  onPicked?: (movie: TmdbMovieCard) => void;
}) {
  const manualSearchStyles = useThemedStyles(makeManualSearchStyles);
  const colors = useColors();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const { mutateAsync: addMovie } = useAddMovie();

  const [query, setQuery] = useState(initialQuery);
  const [debouncedQuery, setDebouncedQuery] = useState(initialQuery.trim());
  const [addedIds, setAddedIds] = useState<Set<string>>(new Set());
  const [addingId, setAddingId] = useState<number | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query.trim()), 400);
    return () => clearTimeout(t);
  }, [query]);

  const { data, isFetching } = useSearchMovies(
    { q: debouncedQuery },
    { query: { enabled: debouncedQuery.length >= 2, queryKey: getSearchMoviesQueryKey({ q: debouncedQuery }) } }
  );
  const results = data?.movies ?? [];

  const handleAdd = useCallback(async (movie: TmdbMovieCard) => {
    // Correction mode — the caller owns what happens to the chosen film.
    if (onPicked) {
      onPicked(movie);
      return;
    }

    setAddingId(movie.tmdbId);
    try {
      await addMovie({
        data: {
          tmdbId: movie.tmdbId,
          mediaType: asMediaType(movie.mediaType),
          title: movie.title,
          releaseYear: movie.releaseYear,
          posterUrl: movie.posterUrl,
          overview: movie.overview,
        },
      });
      await queryClient.invalidateQueries({ queryKey: getListMoviesQueryKey() });
      setAddedIds((prev) => new Set(prev).add(titleKey(movie)));
    } catch {
      showToast({ title: `Could not add "${movie.title}"`, variant: 'error' });
    } finally {
      setAddingId(null);
    }
  }, [onPicked, addMovie, queryClient, showToast]);

  return (
    <View style={manualSearchStyles.wrap}>
      {!onPicked && <View style={[manualSearchStyles.divider, { backgroundColor: colors.border }]} />}
      <Text style={[manualSearchStyles.label, { color: colors.mutedForeground }]}>
        {onPicked ? 'SEARCH FOR THE RIGHT FILM' : 'SEARCH FOR IT YOURSELF'}
      </Text>
      <View style={[manualSearchStyles.searchRow, { backgroundColor: colors.muted, borderColor: colors.border }]}>
        <Ionicons name="search-outline" size={16} color={colors.textFaint} style={{ marginRight: 8 }} />
        <TextInput
          style={[manualSearchStyles.searchInput, { color: colors.foreground }, webInputReset]}
          value={query}
          onChangeText={setQuery}
          placeholder="Type the film's title…"
          placeholderTextColor={colors.textFaint}
          autoCapitalize="none"
          returnKeyType="search"
        />
        {query.length > 0 && (
          <TouchableOpacity onPress={() => setQuery('')} hitSlop={8}>
            <Ionicons name="close-circle" size={18} color={colors.textFaint} />
          </TouchableOpacity>
        )}
      </View>

      {isFetching ? (
        <ActivityIndicator color={colors.primary} style={{ marginTop: 14 }} />
      ) : debouncedQuery.length >= 2 && results.length === 0 ? (
        <Text style={[manualSearchStyles.emptyText, { color: colors.mutedForeground }]}>
          No films found for "{debouncedQuery}"
        </Text>
      ) : (
        results.map((movie) => {
          const added = addedIds.has(titleKey(movie));
          return (
            <View key={movie.tmdbId} style={[manualSearchStyles.filmRow, { borderBottomColor: colors.border }]}>
              {movie.posterUrl ? (
                <Image source={{ uri: movie.posterUrl }} style={manualSearchStyles.filmPoster} contentFit="cover" />
              ) : (
                <View style={[manualSearchStyles.filmPoster, manualSearchStyles.filmPosterFallback]}>
                  <Ionicons name="film-outline" size={16} color={colors.iconFaint} />
                </View>
              )}
              <View style={{ flex: 1 }}>
                <Text style={[manualSearchStyles.filmTitle, { color: colors.foreground }]} numberOfLines={1}>
                  {movie.title}
                </Text>
                {movie.releaseYear ? (
                  <Text style={[manualSearchStyles.filmYear, { color: colors.mutedForeground }]}>{movie.releaseYear}</Text>
                ) : null}
              </View>
              {added ? (
                <Ionicons name="checkmark-circle" size={22} color={colors.success} />
              ) : addingId === movie.tmdbId ? (
                <ActivityIndicator color={colors.primary} size="small" />
              ) : (
                <TouchableOpacity onPress={() => handleAdd(movie)} hitSlop={8}>
                  <Ionicons
                    name={onPicked ? 'checkmark-circle-outline' : 'add-circle-outline'}
                    size={26}
                    color={colors.primary}
                  />
                </TouchableOpacity>
              )}
            </View>
          );
        })
      )}
    </View>
  );
}

/**
 * "Not a match" correction sheet.
 *
 * Gemini reads a title off a caption or a still and we take TMDB's best hit
 * for it, which is usually right but not always — remakes and shared titles
 * are the common miss (a 1932 Scarface where the post meant 1983). This lets
 * the user swap in the film they actually meant, pre-filled with the title
 * that was extracted so the correction usually takes one tap.
 *
 * The picked film replaces the match in place, so it keeps its selection and
 * flows on to whatever destination the user chooses — rather than being
 * added somewhere separately and leaving the wrong one behind.
 */
function CorrectMatchSheet({
  visible,
  originalTitle,
  onPick,
  onClose,
}: {
  visible: boolean;
  originalTitle: string;
  onPick: (movie: TmdbMovieCard) => void;
  onClose: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = useColors();

  return (
    <Modal transparent visible={visible} onRequestClose={onClose} animationType="slide" statusBarTranslucent>
      <KeyboardAvoidingView style={styles.overlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <TouchableOpacity style={styles.backdrop} activeOpacity={1} onPress={onClose} />
        <View style={[styles.sheet, { backgroundColor: colors.background, paddingBottom: Platform.OS === 'ios' ? 34 : 20 }]}>
          <View style={styles.handleContainer}>
            <View style={[styles.handle, { backgroundColor: colors.border }]} />
          </View>

          <View style={[styles.header, { borderBottomColor: colors.border }]}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.headerTitle, { color: colors.foreground }]}>Find the right film</Text>
              <Text style={[styles.headerSub, { color: colors.mutedForeground }]} numberOfLines={2}>
                Replacing "{originalTitle}"
              </Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn} hitSlop={8}>
              <Ionicons name="close" size={20} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          <ScrollView
            style={{ flexShrink: 1 }}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <ManualFilmSearch initialQuery={originalTitle} onPicked={onPick} />
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const makeManualSearchStyles = (c: Palette) => StyleSheet.create({
  wrap: { marginTop: 8, width: '100%' },
  divider: { height: StyleSheet.hairlineWidth, marginBottom: 20 },
  label: { fontSize: 11, fontFamily: 'Inter_600SemiBold', letterSpacing: 0.8, marginBottom: 10 },
  searchRow: {
    flexDirection: 'row', alignItems: 'center',
    borderWidth: 1, borderRadius: 10,
    paddingHorizontal: 12, height: 42,
  },
  searchInput: { flex: 1, fontSize: 14, fontFamily: 'Inter_400Regular' },
  emptyText: { fontSize: 13, fontFamily: 'Inter_400Regular', textAlign: 'center', marginTop: 16 },
  filmRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, marginTop: 4,
  },
  filmPoster: { width: 36, height: 52, borderRadius: 6 },
  filmPosterFallback: { backgroundColor: c.surfaceAlt, alignItems: 'center', justifyContent: 'center' },
  filmTitle: { fontSize: 14, fontFamily: 'Inter_500Medium' },
  filmYear: { fontSize: 12, fontFamily: 'Inter_400Regular', marginTop: 1 },
});

// ── Main sheet ────────────────────────────────────────────────────────────────

export function ShareFilmSheet({ visible, matches, listTitle, sourceUrl = null, onClose, onAddMore, exitAppOnReturn = true }: ShareFilmSheetProps) {
  const styles = useThemedStyles(makeStyles);
  const colors = useColors();
  const [addedCount, setAddedCount] = useState(0);
  const [multiMode, setMultiMode] = useState<BulkAddMode | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  /**
   * The locker, read through a ref.
   *
   * The effect that sets the default selection runs on `visible` alone —
   * deliberately, so reopening the sheet does not re-tick boxes somebody
   * has just unticked. Reading the locker through a ref keeps it out of
   * that dependency list while still being current when the effect fires.
   */
  const locker = useLockerByTitle();
  const lockerRef = useRef(locker);
  useEffect(() => { lockerRef.current = locker; }, [locker]);
  // Bumped every time the sheet opens fresh — remounts the ErrorBoundary below
  // so a crash on one share doesn't permanently wedge the fallback UI in place
  // for every share after it.
  const [openId, setOpenId] = useState(0);

  // Films the user corrected via "Not a match?", keyed by the index of the
  // match they replaced. Held as an overlay on `matches` rather than editing
  // a copy of it, so a correction survives the parent re-rendering with the
  // same props and the original extracted title stays available to pre-fill
  // the search if they correct it again.
  const [corrections, setCorrections] = useState<Record<number, TmdbMovieCard>>({});
  // Which match the correction sheet is open for; null when closed.
  const [correctingIndex, setCorrectingIndex] = useState<number | null>(null);

  /**
   * The matched film whose detail sheet is open, if any.
   *
   * A match arrives with enough to show immediately — title, year, poster,
   * synopsis — so the sheet opens populated and only the rest of the TMDB
   * detail has to load.
   */
  const [openFilm, setOpenFilm] = useState<GeminiMovieMatch | null>(null);

  // Candidates are matches that passed confidence threshold and have a TMDB id
  const candidates = matches
    .map((m, i) => {
      const corrected = corrections[i];
      if (!corrected) return { ...m, sourceIndex: i };
      return {
        ...m,
        sourceIndex: i,
        tmdb_id: corrected.tmdbId,
        title: corrected.title,
        release_year: corrected.releaseYear,
        poster_url: corrected.posterUrl,
        overview: corrected.overview,
        // A film the user picked themselves is certain by definition, and
        // must clear the threshold below even if the original guess didn't.
        confidence_score: 1,
      };
    })
    .filter((m) => m.confidence_score >= CONFIDENCE_THRESHOLD && m.tmdb_id != null);

  /**
   * The best title that was read, whether or not it survived the filter above.
   *
   * A match can be rejected for being under the confidence threshold or for
   * finding nothing on TMDB, and in both cases a title was still read — a
   * reel naming a TV miniseries scores low and matches nothing, but "Houdini"
   * was read perfectly well. Dropping that leaves the user retyping a title
   * the app already has, which is the one thing a search box here should
   * never ask for.
   *
   * Matches arrive sorted by confidence, so the first is the strongest
   * reading.
   */
  const readTitle = matches[0]?.movie_title?.trim() ?? '';

  /**
   * Set when the title the server read is a television series rather than a
   * film — the server checks TMDB's TV index for anything that matched no
   * film, precisely so this case can be named.
   *
   * It is the difference between "we could not read that post" and "that is
   * a programme, not a film", which look identical from an empty sheet and
   * call for completely different things from the user.
   */
  const tvSeries = matches[0]?.tv_series_name?.trim() ?? '';
  const tvSeriesYear = matches[0]?.tv_series_year?.trim() ?? '';

  const handleCorrection = useCallback((movie: TmdbMovieCard) => {
    setCorrections((prev) =>
      correctingIndex === null ? prev : { ...prev, [correctingIndex]: movie }
    );
    // Carry the selection over to the replacement so a corrected film stays
    // in the set the footer actions act on.
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const replaced = correctingIndex === null ? undefined : matches[correctingIndex];
      if (replaced?.tmdb_id != null) next.delete(String(replaced.tmdb_id));
      next.add(String(movie.tmdbId));
      return next;
    });
    setCorrectingIndex(null);
  }, [correctingIndex, matches]);

  // 3+ films offer the playlist/watchlist/both picker; 1-2 use the simpler
  // per-card "Add to Watchlist" flow below instead.
  const isMultiFilm = candidates.length > 2;
  /**
   * A list too long to confirm film by film. Counted on what was
   * identified, not on what was named: forty-six titles of which six
   * matched is a handful of films, and should be offered as one.
   */
  const isLargeList = candidates.length > LARGE_LIST_THRESHOLD;
  /**
   * Named in the source but not matched to a film. Shown as a count, and
   * on request as a list, so a hundred titles that fell out of a thousand
   * do not disappear without trace.
   */
  const unidentified = useMemo(
    () => matches.filter((m) => m.tmdb_id == null),
    [matches]
  );
  const selectedCandidates = candidates.filter((m) => selectedIds.has(String(m.tmdb_id)));

  // Reset state when sheet opens for a new share — default selection is "all".
  useEffect(() => {
    if (visible) {
      setAddedCount(0);
      setMultiMode(null);
      setOpenId((n) => n + 1);
      setCorrections({});
      setCorrectingIndex(null);
      // Films already in the locker start unticked: there is nothing to
      // add, and leaving them ticked means the Add button reports saving
      // films it did not save, because the server drops a duplicate.
      // Still tickable by hand — this is a default, not a prohibition.
      //
      // A caveated film starts unticked for the same reason and with the
      // same escape: the post said outright that what it shows is not
      // this film, so saving it should be something you chose rather
      // than something that happened while you pressed Add All.
      setSelectedIds(new Set(matches
        .filter((m) =>
          m.confidence_score >= CONFIDENCE_THRESHOLD &&
          m.tmdb_id != null &&
          !m.caveat &&
          !lockerRef.current.has(titleKey({ tmdbId: m.tmdb_id, mediaType: m.media_type }))
        )
        .map((m) => String(m.tmdb_id))
      ));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const toggleSelected = useCallback((tmdbId: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const key = String(tmdbId);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }, []);

  const handleAdded = useCallback(() => {
    setAddedCount((n) => n + 1);
  }, []);

  /**
   * Plain dismissal: the backdrop, the header X and Android's back button.
   * Separate from handleReturn, which also leaves the app on the
   * share-intent path — these three never did and should not start.
   * It exists because `onPress={onClose}` would pass the press EVENT as
   * the count now that onClose takes one.
   */
  const dismiss = useCallback(() => {
    onClose(addedCount);
  }, [onClose, addedCount]);

  /**
   * Returning to the app that shared the link is an ANDROID-only promise.
   *
   * BackHandler.exitApp() does nothing at all on iOS — it is not merely
   * discouraged, it is a no-op — so the button below closed the sheet and
   * then called a function with no effect, leaving the person sitting in
   * Film Locker having been told they were going back to Instagram. There
   * is no iOS API that returns you to the previous app; only the person
   * can, with the chevron iOS puts in the status bar when one app opens
   * another. So on iOS the button says Done and promises nothing.
   */
  const canReturnToCaller = exitAppOnReturn && Platform.OS === 'android';

  const handleReturn = useCallback(() => {
    onClose(addedCount);
    if (canReturnToCaller) {
      setTimeout(() => {
        BackHandler.exitApp();
      }, 200);
    }
  }, [onClose, canReturnToCaller, addedCount]);

  const doneLabel = canReturnToCaller ? 'Return to previous app' : 'Done';
  const skipLabel = canReturnToCaller ? 'Return without adding' : 'Close';
  /**
   * Which way the arrow points, which is a statement about where the
   * button goes.
   *
   * A share from another app ends by going BACK to that app, so it points
   * back. Everywhere else — the import screen, the paste box — Done goes
   * onward into Film Locker, and an arrow pointing back at a button that
   * takes you forward is the kind of small wrongness nobody can name but
   * everybody feels.
   */
  const doneIcon = canReturnToCaller ? 'arrow-back' : 'arrow-forward';

  const allAdded = candidates.length > 0 && addedCount >= candidates.length;

  // Derive header text.
  //
  // Counted by kind rather than called films wholesale: this sheet said
  // "25 Films Found" whatever was in it, which was true for as long as
  // only films could be in it and is now wrong on any mixed import.
  const kinds = countKinds(candidates);
  const headerTitle = candidates.length > 0
    ? `🎬 ${describeMatchesTitleCase(kinds)} Found`
    : 'Nothing Found';
  const headerSub = candidates.length > 0
    ? (listTitle
        ? `"${listTitle}" — ${describeMatches(kinds)} identified`
        : `${describeMatches(kinds)} identified`)
    : 'Gemini could not identify a film or series in this post';

  return (
    <>
    <Modal transparent visible={visible} onRequestClose={dismiss} animationType="slide" statusBarTranslucent>
      {/*
        Two-layer overlay/backdrop, matching the sheet pattern already used
        elsewhere in this app (app/(tabs)/index.tsx, app/playlist/[id].tsx,
        FilmDetailModal's report sheet, ShareToFriendSheet). The dim backdrop
        is an absolutely-positioned SIBLING of the sheet, not a flex:1
        wrapper around it — a transparent Android Modal's native root
        doesn't reliably report a definite size to Yoga, so folding the
        background color and tap-to-close handler into the same flex:1 node
        that also sized the sheet (the previous structure here) could
        resolve the sheet to zero height. Combined with `sheet`'s
        overflow:'hidden' below, a zero-height resolution wouldn't just
        squash the content, it would clip it away entirely — leaving only
        the dim backdrop with nothing on top of it. Because the backdrop is
        now a sibling rather than a parent, the sheet's own content no
        longer needs an inner tap-swallowing wrapper either — taps on it
        simply don't land on the separate backdrop element.
      */}
      <KeyboardAvoidingView style={styles.overlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <TouchableOpacity style={styles.backdrop} activeOpacity={1} onPress={dismiss} />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.background,
              paddingBottom: Platform.OS === 'ios' ? 34 : 20,
            },
          ]}
        >
            {/* Handle bar */}
            <View style={styles.handleContainer}>
              <View style={[styles.handle, { backgroundColor: colors.border }]} />
            </View>

            {/* Header */}
            <View style={[styles.header, { borderBottomColor: colors.border }]}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.headerTitle, { color: colors.foreground }]}>{headerTitle}</Text>
                <Text style={[styles.headerSub, { color: colors.mutedForeground }]}>{headerSub}</Text>
              </View>
              <TouchableOpacity onPress={dismiss} style={styles.closeBtn} hitSlop={8}>
                <Ionicons name="close" size={20} color={colors.mutedForeground} />
              </TouchableOpacity>
            </View>

            {/* Content — wrapped so a render error shows a real message instead
                of leaving the backdrop blank with nothing on top of it. */}
            <ErrorBoundary
              key={openId}
              FallbackComponent={({ error }) => <SheetCrashFallback error={error} onClose={dismiss} />}
            >
            {multiMode !== null ? (
              /* Bulk add panel — acts on whatever was checked in the selection list */
              <BulkAddPanel
                candidates={selectedCandidates}
                mode={multiMode}
                initialName={listTitle}
                sourceUrl={sourceUrl}
                onDone={handleReturn}
                doneLabel={doneLabel}
                doneIcon={doneIcon}
                onAddMore={onAddMore}
              />
            ) : candidates.length === 0 ? (
              <>
                <ScrollView
                  // flexShrink, not flex:1 — see the comment on the single-film
                  // ScrollView below for why flex:1 collapses this to zero height.
                  style={{ flexShrink: 1 }}
                  contentContainerStyle={styles.scrollContent}
                  keyboardShouldPersistTaps="handled"
                  showsVerticalScrollIndicator={false}
                >
                  <View style={styles.emptyState}>
                    <Ionicons name="film-outline" size={44} color={colors.mutedForeground} />
                    <Text style={[styles.emptyTitle, { color: colors.foreground }]}>
                      {tvSeries
                        ? 'That’s a TV series'
                        : readTitle
                          ? 'Couldn’t match that film'
                          : 'No film identified'}
                    </Text>
                    {/* Three different outcomes, and telling them apart is
                        the whole point — from an empty sheet they look
                        identical, and each calls for something different.

                        A television series is not a failure at all: the
                        post was read correctly. Do not prefill the search,
                        because a film search for a programme's name is a
                        dead end that looks like the app is broken.

                        This branch is now UNREACHABLE on any current build,
                        and its wording has been corrected rather than
                        removed. tv_series_name is only ever set by the
                        pipeline's pass 1b, which runs solely for a caller
                        that did NOT send X-Film-Locker-Supports-Tv — and
                        custom-fetch sends it unconditionally. So this is
                        the safety net for a build that cannot save a
                        series, and it used to say "Film Locker keeps films
                        only", which stopped being true when series were
                        let in. If it ever does show, it now says the thing
                        that would actually be wrong: the APP is old, not
                        the locker's remit.

                        A title that matched nothing is the app knowing what
                        the post says and failing to resolve it. A screenshot
                        would return the same title, so that advice is
                        useless here; the search box is prefilled instead.

                        Reading nothing means the post never named a film,
                        and only a screenshot gets round that. The older
                        wording asked for "a post with a visible film title",
                        which is advice nobody can act on — you cannot edit
                        someone else's post. */}
                    <Text style={[styles.emptySub, { color: colors.mutedForeground }]}>
                      {tvSeries
                        ? `“${tvSeries}”${tvSeriesYear ? ` (${tvSeriesYear})` : ''} is a TV series, and this build of the app can only hold films. Updating to the latest version will let you save it.`
                        : readTitle
                          ? `This post looks like it’s about “${readTitle}”, but that didn’t match a film — it may go by a different title. Search below to add it yourself.`
                          : 'Some posts only show the film on screen. Screenshot the post, then use the camera button in the search bar to read the films out of it.'}
                    </Text>
                  </View>
                  {/* Empty for a series: searching films for its name finds
                      nothing by definition. */}
                  <ManualFilmSearch initialQuery={tvSeries ? '' : readTitle} />
                </ScrollView>
                <View style={[styles.footer, { borderTopColor: colors.border }]}>
                  <TouchableOpacity
                    style={[styles.returnBtn, { backgroundColor: colors.muted }]}
                    onPress={handleReturn}
                    activeOpacity={0.85}
                  >
                    <Ionicons name="arrow-back" size={18} color={colors.mutedForeground} style={{ marginRight: 8 }} />
                    <Text style={[styles.returnBtnText, { color: colors.mutedForeground }]}>
                      {skipLabel}
                    </Text>
                  </TouchableOpacity>
                </View>
              </>
            ) : isLargeList ? (
              <LargeListPanel
                identified={candidates}
                unidentified={unidentified}
                listTitle={listTitle}
                sourceUrl={sourceUrl}
                onDone={handleReturn}
                doneLabel={doneLabel}
                doneIcon={doneIcon}
                onAddMore={onAddMore}
              />
            ) : isMultiFilm ? (
              <>
                {/* Selection checklist — every film defaults to selected */}
                <ScrollView
                  // flexShrink, not flex:1 — see the comment on the single-film
                  // ScrollView below for why flex:1 collapses this to zero height.
                  style={{ flexShrink: 1 }}
                  contentContainerStyle={styles.scrollContent}
                  showsVerticalScrollIndicator={false}
                >
                  <View style={styles.selectHeaderRow}>
                    <Text style={[styles.selectCount, { color: colors.mutedForeground }]}>
                      {selectedCandidates.length} of {candidates.length} selected
                    </Text>
                    <TouchableOpacity
                      onPress={() => setSelectedIds(
                        selectedCandidates.length === candidates.length
                          ? new Set()
                          : new Set(candidates.map((m) => String(m.tmdb_id)))
                      )}
                    >
                      <Text style={styles.selectAllBtn}>
                        {selectedCandidates.length === candidates.length ? 'Deselect all' : 'Select all'}
                      </Text>
                    </TouchableOpacity>
                  </View>
                  {candidates.map((match, i) => (
                    <FilmSelectRow
                      key={`${match.tmdb_id ?? match.movie_title}-${i}`}
                      match={match}
                      selected={selectedIds.has(String(match.tmdb_id))}
                      onToggle={() => match.tmdb_id != null && toggleSelected(match.tmdb_id)}
                      onNotAMatch={() => setCorrectingIndex(match.sourceIndex)}
                      onOpenFilm={setOpenFilm}
                    />
                  ))}
                </ScrollView>

                {/* Footer — destination actions, act on the selected set */}
                <View style={[styles.footer, { borderTopColor: colors.border }]}>
                  <View style={styles.multiSelector}>
                    <TouchableOpacity
                      style={[styles.multiBtn, selectedCandidates.length === 0 && styles.multiBtnDisabled]}
                      onPress={() => setMultiMode('watchlist')}
                      disabled={selectedCandidates.length === 0}
                      activeOpacity={0.8}
                    >
                      <Ionicons name="bookmark-outline" size={18} color={colors.primary} style={{ marginRight: 8 }} />
                      <Text style={styles.multiBtnText}>Add to Watchlist ({selectedCandidates.length})</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.multiBtn, styles.multiBtnSecondary, selectedCandidates.length === 0 && styles.multiBtnDisabled]}
                      onPress={() => setMultiMode('playlist')}
                      disabled={selectedCandidates.length === 0}
                      activeOpacity={0.8}
                    >
                      <Ionicons name="list-outline" size={18} color={colors.textMuted} style={{ marginRight: 8 }} />
                      <Text style={[styles.multiBtnText, { color: colors.textMuted }]}>Add to Playlist</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.multiBtn, styles.multiBtnSecondary, selectedCandidates.length === 0 && styles.multiBtnDisabled]}
                      onPress={() => setMultiMode('both')}
                      disabled={selectedCandidates.length === 0}
                      activeOpacity={0.8}
                    >
                      <Ionicons name="albums-outline" size={18} color={colors.textMuted} style={{ marginRight: 8 }} />
                      <Text style={[styles.multiBtnText, { color: colors.textMuted }]}>Add to Both</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              </>
            ) : (
              <>
                {/* Single film — unchanged inline add-to-watchlist flow */}
                <ScrollView
                  // flexShrink (not flex:1 / flexGrow) — flex:1 sets
                  // flexBasis:0, which contributes nothing to `sheet`'s
                  // content-based auto-height when the sheet never grows
                  // large enough to hit its maxHeight cap (e.g. a single
                  // film card). That's the exact bug: header/footer (plain,
                  // unflexed views) rendered fine while this collapsed to
                  // zero height in between them. flexShrink keeps the
                  // default content-based flexBasis, so short content sizes
                  // correctly, while still shrinking to fit once a long
                  // list (3+ films) pushes the sheet past its cap.
                  style={{ flexShrink: 1 }}
                  contentContainerStyle={styles.scrollContent}
                  showsVerticalScrollIndicator={false}
                >
                  {candidates.map((match, i) => (
                    <FilmCard
                      key={`${match.tmdb_id ?? match.movie_title}-${i}`}
                      match={match}
                      onAdded={handleAdded}
                      onNotAMatch={() => setCorrectingIndex(match.sourceIndex)}
                      onOpenFilm={setOpenFilm}
                      sourceUrl={sourceUrl}
                    />
                  ))}
                </ScrollView>

                <View style={[styles.footer, { borderTopColor: colors.border }]}>
                  {allAdded ? (
                    <>
                    <TouchableOpacity
                      style={[styles.returnBtn, { backgroundColor: colors.success }]}
                      onPress={handleReturn}
                      activeOpacity={0.85}
                    >
                      <Ionicons name={doneIcon} size={18} color={colors.onColor} style={{ marginRight: 8 }} />
                      <Text style={styles.returnBtnText}>{doneLabel}</Text>
                    </TouchableOpacity>
                    {onAddMore ? (
                      <TouchableOpacity onPress={onAddMore} activeOpacity={0.7} style={styles.addMoreBtn}>
                        <Ionicons name="add" size={16} color={colors.primary} />
                        <Text style={styles.addMoreText}>Add more</Text>
                      </TouchableOpacity>
                    ) : null}
                    </>
                  ) : (
                    <TouchableOpacity
                      style={[styles.returnBtn, { backgroundColor: colors.muted }]}
                      onPress={handleReturn}
                      activeOpacity={0.85}
                    >
                      <Ionicons name="arrow-back" size={18} color={colors.mutedForeground} style={{ marginRight: 8 }} />
                      <Text style={[styles.returnBtnText, { color: colors.mutedForeground }]}>
                        {skipLabel}
                      </Text>
                    </TouchableOpacity>
                  )}
                </View>
              </>
            )}
            </ErrorBoundary>
        </View>
      </KeyboardAvoidingView>
    </Modal>

    {/* Sibling of the sheet above, not nested inside it: a Modal within a
        Modal is unreliable on Android, and this file has already been the
        source of one blank-sheet bug caused by Android modal layout. */}
    <CorrectMatchSheet
      visible={correctingIndex !== null}
      // Pre-fill with the title Gemini actually read, not the title of the
      // film it mismatched to — that's the thing the user is trying to find.
      originalTitle={
        correctingIndex === null ? '' : matches[correctingIndex]?.movie_title ?? ''
      }
      onPick={handleCorrection}
      onClose={() => setCorrectingIndex(null)}
    />

    {/* Also a sibling, for the same reason as the sheet above: a Modal
        nested inside another Modal is unreliable on Android, and this file
        has already produced one blank-sheet bug from exactly that.

        Mounted only while a film is open, so it refetches for whichever one
        was tapped rather than keeping the first. */}
    {openFilm?.tmdb_id != null && (
      <FilmDetailModal
        visible
        onClose={() => setOpenFilm(null)}
        tmdbId={openFilm.tmdb_id}
        mediaType={asMediaType(openFilm.media_type)}
        title={openFilm.title ?? openFilm.movie_title}
        posterUrl={openFilm.poster_url ?? ''}
        releaseYear={openFilm.release_year ?? ''}
        overview={openFilm.overview ?? ''}
      />
    )}
    </>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  // overlay lays the sheet out (flex:1, bottom-aligned); backdrop is an
  // absolutely-positioned sibling that only paints the dim tint and handles
  // tap-to-close. See the comment above this component's return for why
  // these are split rather than merged into one flex:1 node.
  overlay: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  sheet: {
    maxHeight: SCREEN_H * 0.85,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    overflow: 'hidden',
  },
  handleContainer: { alignItems: 'center', paddingTop: 12, paddingBottom: 8 },
  handle: { width: 38, height: 4, borderRadius: 2 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: {
    fontSize: 18,
    fontFamily: 'Inter_700Bold',
    letterSpacing: 0.2,
  },
  headerSub: {
    fontSize: 13,
    fontFamily: 'Inter_400Regular',
    marginTop: 3,
    lineHeight: 18,
  },
  closeBtn: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 8,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 4,
  },
  emptyState: {
    alignItems: 'center',
    paddingTop: 32,
    paddingBottom: 20,
    paddingHorizontal: 32,
    gap: 12,
  },
  emptyTitle: {
    fontSize: 16,
    fontFamily: 'Inter_600SemiBold',
    textAlign: 'center',
  },
  emptySub: {
    fontSize: 13,
    fontFamily: 'Inter_400Regular',
    textAlign: 'center',
    lineHeight: 19,
  },
  footer: {
    paddingHorizontal: 16,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  returnBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: 50,
    borderRadius: 12,
  },
  /* Deliberately quiet, and below Done rather than beside it: the common
     ending is to go on into the app, and a second equal-weight button
     turns one obvious action into a choice between two. */
  addMoreBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: 6, paddingVertical: 10, marginTop: 4,
  },
  addMoreText: { fontSize: 14, fontFamily: 'Inter_500Medium', color: c.primary },
  returnBtnText: {
    fontSize: 15,
    fontFamily: 'Inter_600SemiBold',
    color: c.onColor,
  },
  multiSelector: {
    gap: 10,
  },
  multiBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.primarySoft,
    borderRadius: 10,
    paddingVertical: 13,
    paddingHorizontal: 16,
    borderWidth: 1,
    borderColor: c.primaryMid,
  },
  multiBtnSecondary: {
    backgroundColor: c.surfaceSubtle,
    borderColor: c.border,
  },
  multiBtnDisabled: {
    opacity: 0.5,
  },
  multiBtnText: {
    fontSize: 14,
    fontFamily: 'Inter_600SemiBold',
    color: c.primary,
  },
  selectHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  selectCount: {
    fontSize: 13,
    fontFamily: 'Inter_400Regular',
  },
  selectAllBtn: {
    fontSize: 13,
    fontFamily: 'Inter_600SemiBold',
    color: c.primary,
  },
});
