import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { useRouter } from 'expo-router';
import { useAuth } from '@clerk/expo';
import { View, StyleSheet, FlatList, TouchableOpacity, Alert, Platform, ActivityIndicator, RefreshControl, Animated, Dimensions, type LayoutChangeEvent } from 'react-native';
import { Text } from '@/components/AppText';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Reanimated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  runOnJS,
} from 'react-native-reanimated';
import { useToast } from '@/components/ToastProvider';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import {
  useListMovies,
  getListMoviesQueryKey,
  useDeleteMovie,
  useSearchMovies,
  useGetTrending,
  getGetTrendingQueryKey,
  getSearchMoviesQueryKey,
  type Movie,
  type TmdbMovieCard,
  type GeminiMovieMatch,
} from '@workspace/api-client-react';
import { MovieCard, MovieCardSkeleton } from '@/components/MovieCard';
import { GridTopCaps } from '@/components/GridTopCaps';
import { LoadError } from '@/components/LoadError';
import { SearchResultRow } from '@/components/SearchResultRow';
import { getDeviceRegion } from '@/lib/region';
import { useWatchedTitles, titleKey, asMediaType } from '@/hooks/useLockerTitles';
import { FilmDetailModal } from '@/components/FilmDetailModal';
import { FilterBar, FilterState, applyFilters, countNoun, type MediaFilter } from '@/components/FilterBar';
import { SearchKindFilter, filterByKind } from '@/components/SearchKindFilter';
import { useBackDismiss } from '@/hooks/useBackDismiss';
import { applySort, defaultSortFor, type SortState } from '@/components/SortSheet';
import { ShareFilmSheet } from '@/components/ShareFilmSheet';
import { confirmDestructive } from '@/lib/confirm';
import {
  useFilmSearchTools,
  FilmSearchBar,
  AiResultRow,
  looksLikeUrl,
  looksLikeSentence,
} from '@/components/FilmSearchTools';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import { useColors } from '@/hooks/useColors';
import { tabBarSpace } from '@/constants/tabBar';
import type { Palette } from '@/constants/colors';

const HORIZONTAL_PADDING = 16;
const COLUMN_GAP = 10;
const SEARCH_DEBOUNCE_MS = 400;

// ── Simple debounce hook ──────────────────────────────────────────────────────

function useDebounce<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}

// ── Modal selection state ─────────────────────────────────────────────────────

interface ModalTarget {
  tmdbId: number;
  /** Film or series. Absent on a row saved before series existed. */
  mediaType?: string | null;
  title: string;
  posterUrl: string;
  releaseYear: string;
  overview: string;
  savedMovie?: Movie;
}

// ── Main screen ───────────────────────────────────────────────────────────────

/**
 * Watchlist and Watched, which were two tabs.
 *
 * They were the same grid over the same query filtered two ways, with the
 * same filters and the same card, and keeping them apart cost a tab slot
 * for no difference. The toggle at the top is the whole distinction now.
 *
 * The route is still "watchlist". Both the share handler and the film
 * modal navigate to it by name, and the tab's label is not its path.
 */
type FilmsMode = 'watchlist' | 'watched';

/**
 * Page order, left to right.
 *
 * The index into this IS the pager's page index, and the folder tabs are
 * drawn from the same array — so the tabs and the pages cannot end up in
 * a different order from one another, which they could while the tabs
 * had their own hardcoded list.
 *
 * Watchlist first because it is the page the screen opens on, and
 * because a swipe left from it reaching Watched and then the Feed tab
 * matches the order the bottom bar reads in.
 */
const MODE_PAGES: FilmsMode[] = ['watchlist', 'watched'];

/**
 * A page of the slider is one screen wide, which is what makes the row
 * of two grids exactly two screens.
 *
 * Read once at module scope rather than per render: this is a phone and
 * the grid is laid out in columns of a fixed width, so a rotation would
 * need the whole screen rebuilt anyway.
 */
const SCREEN_W = Dimensions.get('window').width;

/**
 * How far a drag has to travel before it counts as a change of half
 * rather than a wobble, and how fast a flick has to be to count without
 * travelling that far.
 */
const SWIPE_DISTANCE = SCREEN_W * 0.28;
/**
 * Pixels per SECOND, which is what gesture-handler reports.
 *
 * Spelled out because PanResponder, which this replaced, reports px per
 * MILLISECOND — the same number there would be a thousand times too
 * strict, and the only symptom would be flicks quietly not counting.
 */
const SWIPE_VELOCITY_PX_S = 350;

/**
 * How committed a horizontal drag has to be before this takes it off
 * the grid's vertical scrolling.
 *
 * The grids scroll up and down inside this, so claiming a gesture too
 * eagerly would make the lists feel sticky. 14px of travel AND clearly
 * more sideways than up: both, because either alone catches the first
 * few pixels of an ordinary scroll.
 */
const H_INTENT_PX = 14;

/**
 * Vertical travel that makes this give up and leave the drag to the
 * grid.
 *
 * Paired with H_INTENT_PX rather than replacing it: activeOffsetX says
 * when to take a gesture, failOffsetY says when to stop considering it
 * at all. Without the second, a scroll that drifts a little sideways
 * would eventually cross 14px across and snatch the list away halfway
 * down a flick.
 */
const V_GIVE_UP_PX = 12;

/** Above this much scroll the bar may hide; below it, never. */
const BAR_HIDE_AFTER = 80;

export default function WatchlistScreen() {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const { isSignedIn } = useAuth();

  /**
   * Searching films needs no account; identifying them from a link or photo,
   * and asking for recommendations, all exist to fill your own locker. A
   * guest gets told why rather than nothing happening.
   */
  const requireAccount = useCallback(
    (action: string) => {
      if (isSignedIn) return true;
      Alert.alert(
        'Account needed',
        `Create a free account to ${action}. Searching and browsing films works without one.`,
        [
          { text: 'Not now', style: 'cancel' },
          { text: 'Create account', onPress: () => router.push('/(auth)/sign-up') },
        ]
      );
      return false;
    },
    [isSignedIn, router]
  );
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

  const { showToast } = useToast();
  const [searchQuery, setSearchQuery] = useState('');
  const [mode, setMode] = useState<FilmsMode>('watchlist');
  /**
   * Page order, left to right. The index into this IS the pager's page
   * index, and the folder tabs are drawn from it too, so the tabs and the
   * pages cannot end up in a different order from one another.
   */
  /**
   * How far the two-wide row of grids is slid, in pixels.
   *
   * 0 shows the watchlist, -SCREEN_W shows what has been watched. Only
   * the row moves: the search bar, the folder tabs and the filter row
   * sit above it and never travel, which is the whole point of doing
   * this by hand rather than making the halves pages of a pager.
   *
   * A reanimated shared value, so the drag is tracked on the UI thread
   * — the row carries two full grids of posters and following a finger
   * across the bridge would show.
   */
  const slide = useSharedValue(0);
  const rowStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: slide.value }],
  }));
  // Cleared on switching: the two lists rarely share a director or a
  // streaming service, so carrying a filter across usually lands on an
  // empty grid that looks like the switch did nothing.
  const [filters, setFilters] = useState<FilterState>({});
  const [sort, setSort] = useState<SortState>(defaultSortFor(false));
  const switchMode = useCallback((next: FilmsMode) => {
    setMode(next);
    setFilters({});
    // The sort goes back to the one that half rests in — most recently
    // added for a queue, most recently watched for a history. Carrying the
    // other half's across would sort by a value every film here is missing.
    setSort(defaultSortFor(next === 'watched'));
    slide.value = withTiming(next === 'watched' ? -SCREEN_W : 0, { duration: 220 });
  }, [slide]);

  /**
   * The drag that moves between the two halves.
   *
   * A gesture-handler Pan, NOT a PanResponder, and that is the whole
   * difference between this working and not. The surface being dragged
   * over is a FlatList, and on Android a FlatList scrolls NATIVELY —
   * React Native's JS responder system, which PanResponder is built
   * on, never gets a look in once the native scroll view has claimed
   * the touch. Even asked on capture it simply lost. gesture-handler
   * arbitrates down in the native layer, where the argument actually
   * happens, which is the reason it exists.
   *
   * It arms on ONE SIDE only — whichever way the other half lies.
   *
   * That is the whole trick, and it is what no pager arrangement and no
   * boolean could manage. On the watchlist the other half is to the
   * left, so the threshold is one-sided and a rightward drag never
   * activates this at all: it falls straight through to the tab pager,
   * which slides to Home under your finger exactly as it does on every
   * other tab. On the watched half it is the mirror image.
   *
   * This replaces calling navigate() when a drag ran off the end, which
   * worked but jumped — every other tab change follows your finger, and
   * that one did not.
   *
   * failOffsetY does the other job: stop considering the gesture at all
   * once it has gone far enough DOWN. Without it a scroll that drifts
   * sideways eventually crosses the threshold above and snatches the
   * list away halfway through a flick.
   *
   * Rebuilt when `mode` changes, necessarily: the side it arms on comes
   * from it, and the handlers are worklets that capture it by value.
   */
  const pan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX(
          mode === 'watched' ? H_INTENT_PX : -H_INTENT_PX
        )
        .failOffsetY([-V_GIVE_UP_PX, V_GIVE_UP_PX])
        .onUpdate((e) => {
          'worklet';
          const from = mode === 'watched' ? -SCREEN_W : 0;
          // Clamped at both ends, so the row never shows empty space
          // beside itself. A drag pulling outward is held at the edge
          // and judged on release instead.
          slide.value = Math.min(0, Math.max(-SCREEN_W, from + e.translationX));
        })
        .onEnd((e) => {
          'worklet';
          // Only an inward drag can reach here — the gesture does not
          // arm on the other side — so this is "did it go far enough",
          // not "which way did it go".
          const committed =
            Math.abs(e.translationX) > SWIPE_DISTANCE ||
            Math.abs(e.velocityX) > SWIPE_VELOCITY_PX_S;
          const onWatchlist = mode !== 'watched';

          if (committed) {
            runOnJS(switchMode)(onWatchlist ? 'watched' : 'watchlist');
            return;
          }
          // Timing, not spring. A spring's tail keeps the whole row
          // redrawing for long after it has visibly arrived, which on
          // this much surface reads as the animation dragging its
          // feet. A short curve lands and stops, which is what a pager
          // does.
          slide.value = withTiming(onWatchlist ? 0 : -SCREEN_W, {
            duration: 180,
          });
        }),
    [mode, slide, switchMode]
  );
  /**
   * The filter and sort row slides away as you scroll down and comes back
   * the moment you scroll up — the pattern a browser's address bar uses,
   * for the same reason: on a phone the grid is the screen, and a row of
   * controls you are not currently using is three films you cannot see.
   *
   * Driven by the DIRECTION of travel rather than by absolute position, so
   * it returns from anywhere in the list instead of only from the top.
   */
  const barAnim = useRef(new Animated.Value(1)).current;
  const barShown = useRef(true);
  const lastY = useRef(0);
  /**
   * How tall the row actually is, taken from its own layout.
   *
   * A guessed height is a clipped row at any text size but the one it was
   * guessed at, and the collapse is driven by maxHeight, so being short by
   * four pixels cuts the bottom off the labels. Only ever grown: while the
   * row is collapsing its child measures smaller and smaller, and feeding
   * that back would pin maxHeight at zero.
   */
  const [barHeight, setBarHeight] = useState<number | null>(null);
  const onBarLayout = useCallback((e: LayoutChangeEvent) => {
    const h = e.nativeEvent.layout.height;
    if (h <= 0) return;
    setBarHeight((prev) => (prev == null || h > prev ? h : prev));
  }, []);

  const onScroll = useCallback(
    (e: { nativeEvent: { contentOffset: { y: number } } }) => {
      const y = e.nativeEvent.contentOffset.y;
      const dy = y - lastY.current;
      lastY.current = y;

      // A dead zone, or the bar flickers on the small reversals every
      // finger makes while scrolling. Near the top it is always shown, so
      // a short list never hides its own controls.
      if (Math.abs(dy) < 6) return;
      const next = y < BAR_HIDE_AFTER ? true : dy < 0;
      if (next === barShown.current) return;

      barShown.current = next;
      Animated.timing(barAnim, {
        toValue: next ? 1 : 0,
        duration: 160,
        // Height and opacity are not transform properties, so this cannot
        // run on the UI thread. 160ms of a two-property interpolation is
        // cheap enough to drive from JS; a transform would slide the row
        // out while leaving its gap behind.
        useNativeDriver: false,
      }).start();
    },
    [barAnim]
  );

  const [modalTarget, setModalTarget] = useState<ModalTarget | null>(null);
  const [resultMatches, setResultMatches] = useState<GeminiMovieMatch[]>([]);
  const [resultListTitle, setResultListTitle] = useState<string | null>(null);
  /** The link these results came from, carried into whatever gets saved. */
  const [resultSourceUrl, setResultSourceUrl] = useState<string | null>(null);
  const [showResultSheet, setShowResultSheet] = useState(false);

  /**
   * The camera, the link pipeline and the recommendation bar, shared with
   * Home. Results from a link or a photo land in the same confirmation sheet
   * either way, so one callback covers both.
   */
  const tools = useFilmSearchTools({
    requireAccount,
    onMatches: useCallback((matches: GeminiMovieMatch[], listTitle: string | null, src: string | null) => {
      setResultMatches(matches);
      setResultListTitle(listTitle);
      setResultSourceUrl(src);
      setShowResultSheet(true);
    }, []),
  });

  const debouncedQuery = useDebounce(searchQuery.trim(), SEARCH_DEBOUNCE_MS);
  const isSearchActive =
    debouncedQuery.length >= 2 && !looksLikeUrl(debouncedQuery) && !looksLikeSentence(debouncedQuery);

  /**
   * What the back gesture closes here, nearest layer first. Same reasoning
   * as Home: a search and the recommendation bar are component state, so
   * the navigator does not know they are open and back would otherwise
   * jump the whole tab.
   *
   * The filter sheet is a Modal and closes itself.
   */
  useBackDismiss([
    { when: tools.aiOpen, dismiss: tools.toggleAi },
    { when: searchQuery.length > 0, dismiss: () => setSearchQuery('') },
  ]);

  // The locker is this user's own films — nothing to fetch without an
  // account, and it would 401 on every render for a guest.
  const watchedTitles = useWatchedTitles();
  /**
   * Something to look at on this tab without an account.
   *
   * App review rejected the app twice over 5.1.1(v), the second time
   * saying it "still requires users to register before accessing film
   * listing". The redirect was already gone by then and search already
   * worked signed out — but the tab called Films showed a signed-out
   * visitor no films whatever, only a panel about the watchlist they
   * could not have. Browsing films is not account based, so this tab now
   * lists some. Saving one still needs an account, which is the part that
   * genuinely is.
   */
  const region = useMemo(() => getDeviceRegion(), []);
  const { data: trendingData, isLoading: trendingLoading } = useGetTrending(
    { region },
    { query: { queryKey: getGetTrendingQueryKey({ region }), enabled: !isSignedIn } },
  );
  const guestFilms = trendingData?.movies ?? [];
  const { data: moviesData, isLoading, isError, error, isRefetching, refetch } = useListMovies(
    { query: { queryKey: getListMoviesQueryKey(), enabled: Boolean(isSignedIn) } }
  );
  const { mutateAsync: deleteMovie } = useDeleteMovie();

  // TMDB search — only fires when query has ≥ 2 chars.
  // params.q and queryKey both derive from debouncedQuery so they stay aligned;
  // when disabled the fetch never runs so the empty-string param is harmless.
  const {
    data: searchData,
    isFetching: isSearchFetching,
  } = useSearchMovies(
    { q: debouncedQuery || '' },
    {
      query: {
        enabled: isSearchActive,
        queryKey: getSearchMoviesQueryKey({ q: debouncedQuery }),
      },
    }
  );

  const allMovies = moviesData?.movies ?? [];
  /**
   * The same query, split in two — both halves, always.
   *
   * This used to compute only the open half, from `mode`. The two are now
   * the two pages of a pager, and a pager builds the page either side of
   * the one you are looking at, so the other list has to exist BEFORE it
   * is swiped to. Computing it on the flip would mean swiping onto an
   * empty grid that fills in a frame later.
   */
  const byMode = useMemo(
    () => ({
      watchlist: allMovies.filter((m) => !m.isWatched),
      watched: allMovies.filter((m) => m.isWatched),
    }),
    [allMovies]
  );
  const watchlistMovies = byMode[mode];
  const watchedCount = useMemo(() => allMovies.filter((m) => m.isWatched).length, [allMovies]);
  const watchlistCount = allMovies.length - watchedCount;

  // Kind AND id → saved row, for quick look-up in search results. The id
  // alone would hand a searched-for series the locker row of the film that
  // shares its number.
  const savedByTitle = useMemo(
    () => new Map(allMovies.map((m) => [titleKey(m), m])),
    [allMovies]
  );

  const filteredFor = useCallback(
    // Sorted after filtering rather than before: ordering a list and then
    // removing most of it does the same work twice.
    (m: FilmsMode) => applySort(applyFilters(byMode[m], filters), sort),
    [byMode, filters, sort]
  );
  const filteredMovies = filteredFor(mode);

  const searchResults = searchData?.movies ?? [];
  /**
   * Films, series or both, over the SEARCH results only.
   *
   * Deliberately separate from `filters.mediaType`, which narrows the
   * locker. They answer different questions -- one is "what do I have",
   * the other "which of these twenty did I mean" -- and tying them
   * together would mean a search silently re-filtering the locker behind
   * it, or opening the filter sheet to disambiguate a search.
   */
  const [searchKind, setSearchKind] = useState<MediaFilter | undefined>(undefined);
  const shownResults = useMemo(
    () => filterByKind(searchResults, searchKind),
    [searchResults, searchKind],
  );

  // ── Handlers ────────────────────────────────────────────────────────────────

  const handleCloseResultSheet = useCallback(() => {
    setShowResultSheet(false);
    setResultMatches([]);
    setResultListTitle(null);
    queryClient.invalidateQueries({ queryKey: getListMoviesQueryKey() });
  }, [queryClient]);

  const handleDelete = useCallback(
    (id: number) => {
      const title = allMovies.find((m) => m.id === id)?.title ?? 'this film';
      const from = mode === 'watched' ? 'Watched list' : 'watchlist';
      confirmDestructive(`Would you like to remove "${title}" from your ${from}?`, 'Remove', async () => {
        if (Platform.OS !== 'web') {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        }
        try {
          await deleteMovie({ id });
          await queryClient.invalidateQueries({ queryKey: getListMoviesQueryKey() });
        } catch {
          Alert.alert('Error', 'Could not remove the film.');
        }
      });
    },
    [deleteMovie, queryClient, allMovies, mode]
  );

  const openMovieModal = useCallback(
    (movie: TmdbMovieCard, savedMovie?: Movie) => {
      setModalTarget({
        tmdbId: movie.tmdbId,
        mediaType: movie.mediaType,
        title: movie.title,
        posterUrl: movie.posterUrl,
        releaseYear: movie.releaseYear,
        overview: movie.overview,
        savedMovie,
      });
    },
    []
  );

  const openAiResultModal = useCallback(
    (match: GeminiMovieMatch, savedMovie?: Movie) => {
      if (match.tmdb_id == null) return;
      setModalTarget({
        tmdbId: match.tmdb_id,
        mediaType: match.media_type,
        title: match.title ?? match.movie_title,
        posterUrl: match.poster_url ?? '',
        releaseYear: match.release_year,
        overview: match.overview ?? '',
        savedMovie,
      });
    },
    []
  );

  const openSavedMovieModal = useCallback((movie: Movie) => {
    setModalTarget({
      tmdbId: movie.tmdbId,
      mediaType: movie.mediaType,
      title: movie.title,
      posterUrl: movie.posterUrl,
      releaseYear: movie.releaseYear,
      overview: movie.overview,
      savedMovie: movie,
    });
  }, []);

  // ── Renderers ────────────────────────────────────────────────────────────────

  const renderSearchResult = useCallback(
    ({ item }: { item: TmdbMovieCard }) => {
      const saved = savedByTitle.get(titleKey(item));
      return (
        <SearchResultRow
          movie={item}
          isSaved={Boolean(saved)}
          savedMovie={saved}
          onPress={openMovieModal}
          isWatched={watchedTitles.has(titleKey(item))}
        />
      );
    },
    [savedByTitle, openMovieModal, watchedTitles]
  );

  const renderAiResult = useCallback(
    ({ item }: { item: GeminiMovieMatch }) => {
      const saved =
        item.tmdb_id != null
          ? savedByTitle.get(titleKey({ tmdbId: item.tmdb_id, mediaType: item.media_type }))
          : undefined;
      return (
        <AiResultRow
          match={item}
          isSaved={Boolean(saved)}
          savedMovie={saved}
          onPress={openAiResultModal}
        />
      );
    },
    [savedByTitle, openAiResultModal]
  );

  const renderWatchlistMovie = useCallback(
    ({ item }: { item: Movie }) => (
      <MovieCard
        id={item.id}
        mediaType={item.mediaType}
        title={item.title}
        releaseYear={item.releaseYear}
        posterUrl={item.posterUrl}
        rating={item.rating}
        // Only ever the tick here. Every card on this screen is in the
        // locker, so a bookmark on each would say nothing.
        lockerStatus={item.isWatched ? 'watched' : null}
        onPress={() => openSavedMovieModal(item)}
        onLongPress={handleDelete}
      />
    ),
    [handleDelete, openSavedMovieModal]
  );

  // ── Render ────────────────────────────────────────────────────────────────────

  /**
   * One half of the locker, drawn as a page.
   *
   * A function rather than a component: a component declared in a render
   * body is a new function on every render, so React unmounts and
   * remounts its whole subtree — which here would drop the grid's scroll
   * position on every keystroke in the search box.
   *
   * `m` is the page being drawn, which during a swipe is NOT `mode`: the
   * page coming in is rendered before it becomes current. So everything
   * in here asks about `m`, and only the things that belong to the
   * screen rather than the page — the refresh spinner, the scroll
   * handler that collapses the search bar — still ask about `mode`.
   */
  const lockerPage = (m: FilmsMode) => (
    <View style={styles.gridArea}>
          <FlatList<Movie>
            key={`locker-grid-${m}`}
            data={filteredFor(m)}
            keyExtractor={(item) => String(item.id)}
            renderItem={renderWatchlistMovie}
            numColumns={3}
            columnWrapperStyle={styles.columnWrapper}
            contentContainerStyle={[
              styles.contentContainer,
              { paddingBottom: tabBarSpace(insets.bottom) },
            ]}
            style={styles.listClip}
            onScroll={m === mode ? onScroll : undefined}
            scrollEventThrottle={16}
            ListEmptyComponent={
              // An empty list and a list that failed to arrive are the same
              // `undefined` from in here, so the error has to be asked about
              // first — otherwise a dead connection reads as "you own no
              // films", which is alarming and wrong.
              isError ? (
                <LoadError
                  title={m === 'watched' ? 'Could not load your films' : 'Could not load your watchlist'}
                  error={error}
                  onRetry={refetch}
                  retrying={isRefetching}
                />
              ) : (
              <View style={styles.emptyState}>
                <Ionicons
                  name={m === 'watched' ? 'checkmark-circle-outline' : 'bookmark-outline'}
                  size={48}
                  color={colors.iconFaint}
                />
                <Text style={styles.emptyTitle}>
                  {Object.keys(filters).length > 0
                    ? 'No films match your filters'
                    : m === 'watched'
                      ? 'Nothing watched yet'
                      : 'Your Watchlist is empty'}
                </Text>
                <Text style={styles.emptySubtitle}>
                  {Object.keys(filters).length > 0
                    ? 'Try clearing your filters'
                    : m === 'watched'
                      ? 'Open a film from your Watchlist and mark it watched to see it here'
                      : 'Search, paste a social link, or ask above for a recommendation'}
                </Text>
                {/* Only on a genuinely empty watchlist. Under a filter the
                    films exist and are merely hidden, and in watched mode
                    an import would not help: what you have seen is not
                    something another app holds a list of. */}
                {Object.keys(filters).length === 0 && m !== 'watched' ? (
                  <TouchableOpacity
                    style={styles.emptyCta}
                    onPress={() => router.push('/import-watchlist')}
                    activeOpacity={0.85}
                  >
                    <Ionicons name="download-outline" size={18} color={colors.primary} />
                    <Text style={styles.emptyCtaText}>Bring a list in</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
              )
            }
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            refreshControl={
              <RefreshControl
                refreshing={isRefetching && m === mode}
                onRefresh={refetch}
                tintColor={colors.primary}
                colors={[colors.primary]}
              />
            }
          />
      <GridTopCaps />
    </View>
  );

  return (
    <View style={styles.root}>
      {/*
       * STABLE HEADER — lives outside any FlatList so these TextInputs never
       * remount on keystroke. Putting inputs inside ListHeaderComponent causes
       * React Native to unmount/remount the header element whenever its deps
       * change, killing focus and crashing the layout cycle.
       */}
      <View style={[styles.screenHeader, { paddingTop: insets.top }]}>
        {/*
          Two tabs along the top, drawn the way a browser draws them: the
          selected one joins the page below it, the other sits behind. That
          is the whole affordance — it says these are two views of one place
          rather than two places.
        */}
        <View style={styles.folderRow}>
          {MODE_PAGES.map((m) => {
            const active = mode === m;
            return (
              <TouchableOpacity
                key={m}
                style={[styles.folderTab, active && styles.folderTabActive]}
                // The same call a committed drag makes, so a tap and a
                // swipe cannot leave the row and the tabs disagreeing
                // about which half is open.
                onPress={() => { if (mode !== m) switchMode(m); }}
                activeOpacity={0.8}
              >
                <Ionicons
                  name={m === 'watched' ? 'checkmark-circle' : 'bookmark'}
                  size={15}
                  color={active ? colors.primary : colors.textFaint}
                />
                <Text style={[styles.folderText, active && styles.folderTextActive]}>
                  {m === 'watched' ? 'Watched' : 'Watchlist'}
                </Text>
                <View style={[styles.folderCount, active && styles.folderCountActive]}>
                  <Text style={[styles.folderCountText, active && styles.folderCountTextActive]}>
                    {m === 'watched' ? watchedCount : watchlistCount}
                  </Text>
                </View>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      {/* The bar itself lives in FilmSearchTools, shared with Home — see the
          note there on why it is a hook plus a presentational component
          rather than one piece. */}
      <FilmSearchBar tools={tools} query={searchQuery} onQueryChange={setSearchQuery} />
      {(tools.isProcessingLink || tools.isRecommending || tools.isExtractingImage) && (
        <Text style={styles.processingHint}>
          {tools.isProcessingLink
            ? 'Extracting films via Gemini…'
            : tools.isExtractingImage
              ? 'Reading films from your image…'
              : 'Asking Gemini for a recommendation…'}
        </Text>
      )}

      {/* Filter bar — hidden while searching or asking the AI, and
          collapsed while scrolling down. */}
      {!isSearchActive && !tools.aiOpen && (
        <Animated.View
          style={{
            opacity: barAnim,
            // Unconstrained until it has been measured once, so the first
            // frame is never the clipped one.
            maxHeight:
              barHeight == null
                ? undefined
                : barAnim.interpolate({ inputRange: [0, 1], outputRange: [0, barHeight] }),
            overflow: 'hidden',
          }}
        >
        <View onLayout={onBarLayout}>
        <FilterBar
          movies={watchlistMovies}
          filters={filters}
          onChange={setFilters}
          sort={sort}
          onSortChange={setSort}
          // "Date watched" is only an order on a list of watched films,
          // and "Your rating" only means anything once there is one — on a
          // watchlist you have, in principle, seen none of these yet, so
          // both the order and the filter would be sorting by nothing.
          sortOptions={
            mode === 'watched'
              ? ['watched', 'added', 'myRating', 'tmdbRating', 'runtime', 'title', 'year']
              : ['added', 'tmdbRating', 'runtime', 'title', 'year']
          }
          showMyRating={mode === 'watched'}
          sortDefault={defaultSortFor(mode === 'watched')}
        />
        </View>
        </Animated.View>
      )}

      {/* Context label row */}
      {tools.aiOpen ? (
        tools.aiResults.length > 0 && (
          <View style={styles.sectionLabelRow}>
            <Text style={styles.sectionLabel}>
              TOP {tools.aiResults.length} RECOMMENDATION{tools.aiResults.length === 1 ? '' : 'S'}
            </Text>
          </View>
        )
      ) : isSearchActive ? (
        <View style={styles.sectionLabelRow}>
          <Text style={styles.sectionLabel}>
            {isSearchFetching
              ? 'SEARCHING TMDB…'
              : `${shownResults.length} RESULT${shownResults.length === 1 ? '' : 'S'}`}
          </Text>
          <TouchableOpacity onPress={() => setSearchQuery('')} hitSlop={8}>
            <Text style={styles.clearSearchText}>Clear Search</Text>
          </TouchableOpacity>
        </View>
      ) : filteredMovies.length > 0 ? (
        <View style={styles.sectionLabelRow}>
          <Text style={styles.sectionLabel}>
            {filteredMovies.length} {countNoun(filteredMovies.length, filters.mediaType).toUpperCase()}
          </Text>
          <Text style={styles.sectionHint}>Hold to remove</Text>
        </View>
      ) : null}

      {/* Films / TV, over the search answer. Only with a search running:
          the locker's own Kind filter lives in the filter sheet, and two
          controls for the same word on screen at once would be a puzzle. */}
      {isSearchActive && !tools.aiOpen && !isSearchFetching && searchResults.length > 0 && (
        <View style={styles.kindRow}>
          <SearchKindFilter
            items={searchResults}
            value={searchKind}
            onChange={setSearchKind}
          />
        </View>
      )}

      {/* ── LIST AREA ── */}
      {tools.aiOpen ? (
        /* AI RECOMMENDATIONS — plain tappable list, no chat, top 6 max */
        <FlatList<GeminiMovieMatch>
          key="ai-results"
          data={tools.aiResults}
          keyExtractor={(item, index) => `ai-${item.tmdb_id ?? index}`}
          renderItem={renderAiResult}
          ListEmptyComponent={
            tools.isRecommending ? (
              <View style={styles.searchingState}>
                <ActivityIndicator color={colors.primary} />
              </View>
            ) : (
              <View style={styles.emptyState}>
                <Ionicons name="sparkles" size={48} color={colors.iconFaint} />
                <Text style={styles.emptyTitle}>Ask for a recommendation</Text>
                <Text style={styles.emptySubtitle}>
                  e.g. "a 90 minute horror film similar to Texas Chainsaw"
                </Text>
              </View>
            )
          }
          contentContainerStyle={{ paddingBottom: tabBarSpace(insets.bottom) }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        />
      ) : isSearchActive ? (
        /* SEARCH RESULTS */
        <FlatList<TmdbMovieCard>
          key="search-results"
          data={shownResults}
          // titleKey, not the id: a title that is both a film and a series
          // comes back as two rows sharing a tmdbId.
          keyExtractor={(item) => titleKey(item)}
          renderItem={renderSearchResult}
          ListEmptyComponent={
            isSearchFetching ? (
              <View style={styles.searchingState}>
                <ActivityIndicator color={colors.primary} />
              </View>
            ) : (
              // Two different situations: TMDB found nothing, or it found
              // things and the Films/TV chip is hiding all of them. The
              // second has a one-tap fix and should say so.
              searchResults.length > 0 ? (
                <View style={styles.emptyState}>
                  <Ionicons
                    name={searchKind === 'tv' ? 'tv-outline' : 'film-outline'}
                    size={48}
                    color={colors.iconFaint}
                  />
                  <Text style={styles.emptyTitle}>
                    {searchKind === 'tv' ? 'No TV series here' : 'No films here'}
                  </Text>
                  <Text style={styles.emptySubtitle}>
                    {searchResults.length} result{searchResults.length === 1 ? '' : 's'} for this
                    search, but none of them {searchKind === 'tv' ? 'are series' : 'are films'}.
                    Try All.
                  </Text>
                </View>
              ) : (
                <View style={styles.emptyState}>
                  <Ionicons name="film-outline" size={48} color={colors.iconFaint} />
                  <Text style={styles.emptyTitle}>Nothing found</Text>
                  <Text style={styles.emptySubtitle}>
                    Try a different title or check your spelling
                  </Text>
                </View>
              )
            )
          }
          contentContainerStyle={{ paddingBottom: tabBarSpace(insets.bottom) }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        />
      ) : isLoading ? (
        /* SKELETON */
        <View style={styles.skeletonGrid}>
          {[...Array(6)].map((_, i) => (
            <MovieCardSkeleton key={i} />
          ))}
        </View>
      ) : (
        /* Signed out: the search above still works, because searching films
           is browsing and guideline 5.1.1(v) requires that to need no
           account. Only the saved list is account based, so only it is
           replaced. */
        !isSignedIn ? (
          trendingLoading ? (
            <View style={styles.skeletonGrid}>
              {[...Array(6)].map((_, i) => (
                <MovieCardSkeleton key={i} />
              ))}
            </View>
          ) : (
            <View style={styles.gridArea}>
              <FlatList<TmdbMovieCard>
                key="guest-grid"
                data={guestFilms}
                keyExtractor={(item) => `guest-${item.tmdbId}`}
                numColumns={3}
                columnWrapperStyle={styles.columnWrapper}
                contentContainerStyle={[
                  styles.contentContainer,
                  { paddingBottom: tabBarSpace(insets.bottom) },
                ]}
                style={styles.listClip}
                showsVerticalScrollIndicator={false}
                ListHeaderComponent={
                  <TouchableOpacity
                    style={styles.guestBanner}
                    onPress={() => router.push('/(auth)/sign-up')}
                    activeOpacity={0.85}
                  >
                    <Ionicons name="bookmark-outline" size={18} color={colors.primary} />
                    <Text style={styles.guestBannerText}>
                      Browse and search freely. Create a free account to save films,
                      rate them and share them with friends.
                    </Text>
                    <Ionicons name="chevron-forward" size={16} color={colors.textFaint} />
                  </TouchableOpacity>
                }
                renderItem={({ item }) => (
                  <MovieCard
                    id={item.tmdbId}
                    mediaType={item.mediaType}
                    title={item.title}
                    releaseYear={item.releaseYear}
                    posterUrl={item.posterUrl}
                    onPress={() => openMovieModal(item)}
                  />
                )}
              />
              <GridTopCaps />
            </View>
          )
        ) : (
        /* THE LOCKER — two halves, side by side, and only this moves.
        
           A row two screens wide holding both grids, slid by transform.
           Everything above it — the search box, the folder tabs, the
           filter row — is outside this view and therefore stands still
           while the halves change, which a pager could not manage
           because a pager moves whole pages.
        
           pointerEvents on the off-screen half is left alone on purpose:
           it is a screen away and cannot be touched, and disabling it
           would cost its FlatList its scroll position. */
        <View style={styles.gridArea}>
          <GestureDetector gesture={pan}>
            {/*
              renderToHardwareTextureAndroid, because this row is two
              screens wide and holds two full grids of poster images.
              Moved by transform alone, it can be drawn once into a GPU
              texture and then slid as a bitmap, instead of Android
              re-rasterising forty-odd images every frame — which is
              what made the slide stutter.
            */}
            <Reanimated.View
              style={[styles.lockerRow, rowStyle]}
              renderToHardwareTextureAndroid
              shouldRasterizeIOS
            >
              {MODE_PAGES.map((m) => (
                <View key={m} style={styles.lockerHalf}>
                  {lockerPage(m)}
                </View>
              ))}
            </Reanimated.View>
          </GestureDetector>
        </View>
        )
      )}

      {/* Film detail modal */}
      {modalTarget && (
        <FilmDetailModal
          visible
          onClose={() => setModalTarget(null)}
          tmdbId={modalTarget.tmdbId}
          mediaType={asMediaType(modalTarget.mediaType)}
          title={modalTarget.title}
          posterUrl={modalTarget.posterUrl}
          releaseYear={modalTarget.releaseYear}
          overview={modalTarget.overview}
          savedMovie={modalTarget.savedMovie}
          /**
           * Adding a film from a search result closes the search, which on
           * this screen means the film you just added is the thing you are
           * looking at: the saved grid comes back, and the film is in it.
           *
           * Safe to do unconditionally, because the search results replace
           * the saved grid rather than sitting beside it — so a film opened
           * from this screen while a search was running came from the
           * results, and a film opened from the grid cannot have, since
           * there was no query to clear.
           *
           * It does leave one rough edge: added to Watched while the
           * toggle says Watchlist, the grid comes back without it. The
           * toast says "Added to Watched", so it is at least explained,
           * and moving the toggle under somebody as a side effect of
           * adding seemed the worse of the two.
           */
          onAdded={() => setSearchQuery('')}
        />
      )}

      {/* Link/recommendation results — individual add for 1-2 films, playlist/watchlist/both picker for 3+ */}
      <ShareFilmSheet
        visible={showResultSheet}
        matches={resultMatches}
        listTitle={resultListTitle}
        sourceUrl={resultSourceUrl}
        onClose={handleCloseResultSheet}
        exitAppOnReturn={false}
      />
    </View>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────

const makeStyles = (c: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.background },
  contentContainer: { paddingHorizontal: HORIZONTAL_PADDING },

  screenHeader: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    paddingHorizontal: HORIZONTAL_PADDING,
    paddingBottom: 0,
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: c.border,
  },
  folderRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 6, flex: 1 },
  folderTab: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderTopLeftRadius: 10,
    borderTopRightRadius: 10,
    backgroundColor: c.surfaceAlt,
  },
  // The selected tab joins the page: it takes the page's own background and
  // sits a pixel lower, so the line under the header reads as broken by it.
  folderTabActive: { backgroundColor: c.background, marginBottom: -1, paddingBottom: 11 },
  folderText: { fontSize: 14, fontFamily: 'Inter_600SemiBold', color: c.textFaint },
  folderTextActive: { color: c.text },
  folderCount: {
    minWidth: 20,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 9,
    backgroundColor: c.surfaceSubtle,
    alignItems: 'center',
  },
  folderCountActive: { backgroundColor: c.primarySoft },
  folderCountText: { fontSize: 11, fontFamily: 'Inter_700Bold', color: c.textFaint },
  folderCountTextActive: { color: c.primary },

  // Search / paste-link bar, plus the separate AI recommendation bar
  // Same shape as searchContainer but blue-tinted, so it reads as a distinct
  // "AI mode" even mid-animation. Width is driven by the animated `flex`
  // style prop passed alongside this at the call site, not by anything here.
  processingHint: {
    fontSize: 11,
    fontFamily: 'Inter_400Regular',
    color: c.textMuted,
    marginHorizontal: HORIZONTAL_PADDING,
    marginBottom: 8,
  },

  // Section label
  kindRow: { paddingHorizontal: 16 },
  sectionLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: HORIZONTAL_PADDING,
    paddingTop: 4,
    paddingBottom: 10,
  },
  sectionLabel: {
    fontSize: 10,
    fontFamily: 'Inter_600SemiBold',
    color: c.textFaint,
    letterSpacing: 1.5,
  },
  sectionHint: { fontSize: 11, fontFamily: 'Inter_400Regular', color: c.textFaint },
  clearSearchText: {
    fontSize: 12,
    fontFamily: 'Inter_600SemiBold',
    color: c.primary,
  },

  // Search result rows

  guestBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: 12,
    backgroundColor: c.surfaceSubtle,
    borderRadius: 10,
  },
  guestBannerText: {
    flex: 1,
    fontSize: 13,
    fontFamily: 'Inter_400Regular',
    color: c.textMuted,
    lineHeight: 18,
  },

  // Grid
  /** Keeps a card that is halfway out of view from painting over the row
      above it; the rounded edge itself is GridTopCaps' job. */
  listClip: { overflow: 'hidden' },
  /** Holds the list and the rounded caps drawn on top of it. */
  gridArea: { flex: 1 },
  /* Two screens wide, laid out in a row: the halves sit side by side and
     the whole thing is slid by transform. */
  lockerRow: { flex: 1, flexDirection: 'row', width: SCREEN_W * 2 },
  lockerHalf: { width: SCREEN_W },
  columnWrapper: { gap: COLUMN_GAP, marginBottom: COLUMN_GAP },
  skeletonGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: HORIZONTAL_PADDING,
    gap: COLUMN_GAP,
  },

  // Empty / loading states
  emptyState: {
    alignItems: 'center',
    paddingVertical: 48,
    paddingHorizontal: 32,
  },
  emptyTitle: {
    fontSize: 17,
    fontFamily: 'Inter_600SemiBold',
    color: c.textStrong,
    marginTop: 16,
    textAlign: 'center',
  },
  emptyCta: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    marginTop: 20, paddingVertical: 11, paddingHorizontal: 18,
    borderRadius: 12, backgroundColor: c.primarySoft,
    borderWidth: StyleSheet.hairlineWidth, borderColor: c.primaryMid,
  },
  emptyCtaText: { fontSize: 14, fontFamily: 'Inter_600SemiBold', color: c.primary },
  emptySubtitle: {
    fontSize: 14,
    fontFamily: 'Inter_400Regular',
    color: c.textFaint,
    marginTop: 8,
    textAlign: 'center',
    lineHeight: 20,
  },
  searchingState: {
    paddingVertical: 40,
    alignItems: 'center',
  },
});

