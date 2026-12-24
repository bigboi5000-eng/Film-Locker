/**
 * Someone else's profile.
 *
 * The job of this screen is to give a reason to follow the person, so it
 * leads with their films rather than with three numbers. What it can show
 * depends entirely on where the viewer stands, and the three bars are not
 * the same:
 *
 *  - ratings, reviews, playlists and the WATCHLIST need a one-way accepted
 *    follow (or a public account);
 *  - watched films need a mutual follow, which is the strictest bar in the
 *    app and the reason the hero imagery is not built from them alone —
 *    for anyone you have just discovered, recentWatched is null;
 *  - the follower and following counts are public, their lists are not.
 *
 * The two halves of a locker are deliberately not equally private. What
 * somebody has watched is a record of what they did; a watchlist is nearer
 * a wishlist, which is why it sits on the looser bar and is the one section
 * of someone's films a stranger can actually see.
 *
 * The server decides all of that and sends null for a section the viewer
 * may not see, so nothing here infers visibility from the relationship.
 *
 * Viewing yourself, the server hands over everything, correctly — it is
 * your data — and the screen shows all of it. There used to be a "Preview
 * as a visitor" toggle that re-applied a stranger's rules here so you
 * could see what you looked like to someone who had just found you. It
 * went because two versions of the same page is the thing people found
 * confusing: you looked at your profile, looked again, and it had
 * different films on it. The account-type explanation now says in words
 * what the preview was showing in pictures.
 */
import React, { useCallback, useMemo, useState } from 'react';
import { View, StyleSheet, TouchableOpacity, ActivityIndicator, ScrollView, RefreshControl, FlatList, Alert } from 'react-native';
import { Text } from '@/components/AppText';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import {
  useGetUserProfile,
  getGetUserProfileQueryKey,
  useFollowUser,
  useUnfollowUser,
  useGetFollows,
  getGetFollowsQueryKey,
  getGetNotificationUsersQueryKey,
  type ProfileFilmCard,
} from '@workspace/api-client-react';
import { PlaylistCard } from '@/components/PlaylistCard';
import { UserFilmsSheet, type UserFilmsMode } from '@/components/UserFilmsSheet';
import { FilmDetailModal } from '@/components/FilmDetailModal';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import { useColors } from '@/hooks/useColors';
import { tabBarSpace } from '@/constants/tabBar';
import { LockerBadge } from '@/components/LockerBadge';
import { useLockerStatusByTitle, type LockerStatus, titleKey, asMediaType } from '@/hooks/useLockerTitles';
import type { Palette } from '@/constants/colors';

/** How many posters the hero band shows before it starts repeating itself. */
const HERO_POSTERS = 5;

function initialsFor(displayInitials?: string | null, username?: string | null): string {
  return (displayInitials || username || '??').slice(0, 5).toUpperCase();
}

/** One film in a horizontal strip. */
function FilmStripCard({
  film,
  meta,
  lockerStatus,
  onPress,
}: {
  film: ProfileFilmCard;
  meta?: string | null;
  lockerStatus?: LockerStatus;
  onPress: () => void;
}) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  return (
    <TouchableOpacity style={styles.filmCard} onPress={onPress} activeOpacity={0.8}>
      {/* Looking at somebody's films is looking for what to watch next,
          so which of them you already have is worth seeing here too. */}
      <View>
        {film.posterUrl ? (
          <Image source={{ uri: film.posterUrl }} style={styles.filmPoster} contentFit="cover" />
        ) : (
          <View style={[styles.filmPoster, styles.filmPosterFallback]}>
            <Ionicons name="film-outline" size={22} color={colors.textFaint} />
          </View>
        )}
        <LockerBadge status={lockerStatus ?? null} size={18} />
      </View>
      <Text style={styles.filmTitle} numberOfLines={2}>
        {film.title ?? 'Unknown film'}
      </Text>
      {meta ? <Text style={styles.filmMeta}>{meta}</Text> : null}
    </TouchableOpacity>
  );
}

/** A 1–5 score as stars, which reads faster than a number in a strip. */
function stars(rating: number | null | undefined): string | null {
  if (typeof rating !== 'number' || rating < 1) return null;
  return '★'.repeat(Math.min(rating, 5));
}

export interface UserProfileViewProps {
  /** Whose profile. Your own renders everything; a visitor's is narrowed. */
  clerkId: string;
  /**
   * Go back, when there is a back to go to.
   *
   * Omitted on the Profile TAB, which is not pushed onto anything — a
   * chevron there would either do nothing or pop something the person
   * never navigated from.
   */
  onBack?: () => void;
  /** Header controls for the owner's own tab: the gear, the bell. */
  headerRight?: React.ReactNode;
  /**
   * True on the Profile TAB, where the floating tab bar hovers over the
   * bottom of this list and nothing reserves space for it.
   *
   * Passed in rather than inferred from `onBack` being absent, which
   * happens to be true today and is not the same question: a screen can
   * be pushed without a chevron, and a tab could one day have one.
   */
  underTabBar?: boolean;
}

/**
 * Somebody's profile, as the people who look at it see it.
 *
 * Used twice: pushed from anywhere a username is tapped, and as the
 * Profile tab, where the clerkId is your own. Those were going to be two
 * screens showing the same thing, which is two sets of privacy rules to
 * keep in step — and the rules here are the fiddly ones, with watched
 * films behind a mutual follow and the watchlist behind a one-way one.
 */
export function UserProfileView({ clerkId, onBack, headerRight, underTabBar }: UserProfileViewProps) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const queryClient = useQueryClient();

  const [busy, setBusy] = useState(false);
  // Which half of their locker is open as a full list, or null for none.
  const [filmsSheet, setFilmsSheet] = useState<UserFilmsMode | null>(null);
  const [selected, setSelected] = useState<ProfileFilmCard | null>(null);
  const lockerStatusByTitle = useLockerStatusByTitle();

  const { data, isLoading, refetch, isRefetching } = useGetUserProfile(clerkId, {
    query: { queryKey: getGetUserProfileQueryKey(clerkId), enabled: Boolean(clerkId) },
  });
  const { mutateAsync: followUser } = useFollowUser();
  const { mutateAsync: unfollowUser } = useUnfollowUser();
  const { data: followsData } = useGetFollows();

  const isFilmPal = (() => {
    const following = followsData?.following ?? [];
    const followerIds = new Set((followsData?.followers ?? []).map((u) => u.clerkId));
    return following.some((u) => u.clerkId === clerkId && followerIds.has(u.clerkId));
  })();

  /**
   * The posters behind the name.
   *
   * Drawn from whatever this viewer is allowed to see, in order of how much
   * it says about the person: what they have watched, then what they have
   * rated, then the covers of their public playlists. A profile with none of
   * those gets the gradient on its own rather than a row of grey holes.
   */
  const heroPosters = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (uri?: string | null) => {
      if (!uri || seen.has(uri) || out.length >= HERO_POSTERS) return;
      seen.add(uri);
      out.push(uri);
    };
    if (!data) return out;

    // Whatever the server sent, in the order that fills the band soonest.
    // The watchlist comes before ratings because it is the reason a
    // stranger's profile has a hero at all: watched films are hidden
    // until the follow is mutual, so for anybody newly discovered it is
    // the only section of their films with anything in it.
    for (const f of data.recentWatched ?? []) push(f.posterUrl);
    for (const f of data.recentWatchlist ?? []) push(f.posterUrl);
    for (const f of data.recentRatings ?? []) push(f.posterUrl);
    for (const pl of data.publicPlaylists ?? []) (pl.coverPosters ?? []).forEach(push);
    return out;
  }, [data]);

  /**
   * What "Public" or "Private" actually means, for whoever is reading it.
   *
   * Two words were being asked to carry the app's whole visibility model,
   * and they carried none of it: nothing on the screen said which of
   * somebody's lists a stranger can see, or that watched films are a
   * stricter bar than the watchlist. People change this setting without
   * knowing what it does and then cannot tell whether it worked.
   *
   * Written from the reader's side. On your own profile it says what
   * other people can see of yours and offers the switch; on somebody
   * else's it says what you can see of theirs, which is the question you
   * are actually asking when you tap it.
   */
  const explainAccountType = useCallback(() => {
    // Read off `data` rather than the destructured user/isSelf below:
    // those come after this component's early returns, and a hook cannot.
    const isPrivate = data?.user?.isPrivate ?? false;
    const name = data?.user?.username ?? 'They';

    if (data?.followStatus === 'self') {
      Alert.alert(
        isPrivate ? 'Your account is private' : 'Your account is public',
        isPrivate
          ? 'People have to send a follow request, and you choose whether to accept. ' +
            'Until you do, they cannot see your watchlist, your ratings or your playlists.\n\n' +
            'Films you have watched are stricter again: only Film Pals see those — people ' +
            'you follow who follow you back.'
          : 'Anyone can follow you without asking, and anyone can see your watchlist, your ' +
            'ratings and your public playlists.\n\n' +
            'Films you have watched are the exception: only Film Pals see those — people ' +
            'you follow who follow you back.',
        [
          { text: 'Got it', style: 'cancel' },
          { text: 'Change this', onPress: () => router.push('/settings') },
        ],
      );
      return;
    }

    Alert.alert(
      isPrivate ? 'Private account' : 'Public account',
      isPrivate
        ? `${name} has to accept your follow request before you can see their watchlist, ` +
          'their ratings or their playlists.\n\n' +
          'Films they have watched need more than that: you each have to follow the other.'
        : `You can see ${name}'s watchlist, ratings and public playlists without following them, ` +
          'and you can follow without asking.\n\n' +
          'Films they have watched are the exception: you each have to follow the other first.',
      [{ text: 'Got it' }],
    );
  }, [data, router]);

  const invalidate = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: getGetUserProfileQueryKey(clerkId) }),
      queryClient.invalidateQueries({ queryKey: getGetFollowsQueryKey() }),
      queryClient.invalidateQueries({ queryKey: getGetNotificationUsersQueryKey() }),
    ]);
  }, [queryClient, clerkId]);

  const handleFollow = useCallback(async () => {
    setBusy(true);
    try {
      await followUser({ data: { followeeId: clerkId } });
      await invalidate();
    } catch {
      Alert.alert('Error', 'Could not follow this user.');
    } finally {
      setBusy(false);
    }
  }, [followUser, invalidate, clerkId]);

  const handleUnfollow = useCallback(async () => {
    setBusy(true);
    try {
      await unfollowUser({ userId: clerkId });
      await invalidate();
    } catch {
      Alert.alert('Error', 'Could not unfollow this user.');
    } finally {
      setBusy(false);
    }
  }, [unfollowUser, invalidate, clerkId]);

  const openConnections = useCallback(
    (mode: 'followers' | 'following') => {
      router.push({
        pathname: '/connections/[userId]',
        params: { userId: clerkId, mode, username: data?.user.username ?? '' },
      });
    },
    [router, clerkId, data?.user.username]
  );

  if (isLoading || !data) {
    return (
      <View style={[styles.root, styles.centerFill, { paddingTop: insets.top }]}>
        {isLoading ? (
          <ActivityIndicator color={colors.primary} size="large" />
        ) : (
          <>
            <Ionicons name="person-outline" size={40} color={colors.iconFaint} />
            <Text style={styles.notFoundText}>User not found</Text>
          </>
        )}
        {onBack && (
          <TouchableOpacity onPress={onBack} style={styles.backLink} activeOpacity={0.7}>
            <Text style={styles.backLinkText}>Go back</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  }

  const {
    user,
    followStatus,
    followsYou,
    stats,
    publicPlaylists,
    recentRatings,
    recentComments,
    recentWatched,
    recentWatchlist,
  } = data;
  const initials = initialsFor(user.displayInitials, user.username);
  const them = user.username ?? 'them';
  const isSelf = followStatus === 'self';

  /**
   * Your own profile shows you everything on it.
   *
   * There was a "Preview as a visitor" toggle here that re-rendered the
   * page under a stranger's rules. It went because the two views being
   * different is the thing people found confusing: you looked at your
   * profile, then looked again and it had other films on it. The server
   * already narrows what a VISITOR is sent, which is where the rule that
   * matters lives — watched films need a follow each way, the watchlist
   * needs one — so nothing here has to re-derive it.
   */
  const shownWatched = recentWatched;
  const shownWatchlist = recentWatchlist;
  const shownRatings = recentRatings;
  const shownComments = recentComments;
  const shownPlaylists = publicPlaylists;

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        {onBack ? (
          <TouchableOpacity onPress={onBack} style={styles.backBtn} activeOpacity={0.7}>
            <Ionicons name="chevron-back" size={24} color={colors.text} />
          </TouchableOpacity>
        ) : null}
        <Text style={styles.headerTitle} numberOfLines={1}>{user.username ?? 'Profile'}</Text>
        {headerRight}
      </View>

      {/* Pull to refresh.
          
          A profile is assembled server-side from half a dozen things that
          change elsewhere — a playlist made public on its own screen, a
          film marked watched, a follow accepted from the Inbox — and every
          one of those has to remember to invalidate this query or the
          screen quietly goes stale. One of them did not, which is how this
          came up. Invalidation is still the fix each time; this is the
          thing that does not need every future caller to get it right. */}
      <ScrollView
        contentContainerStyle={{
          paddingBottom: underTabBar ? tabBarSpace(insets.bottom) : insets.bottom + 32,
        }}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={isRefetching}
            onRefresh={() => { void refetch(); }}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
      >
        {/* Hero — their films, dimmed, behind their name. */}
        <View style={styles.hero}>
          <View style={styles.heroPosters}>
            {heroPosters.map((uri, i) => (
              <Image key={i} source={{ uri }} style={styles.heroPoster} contentFit="cover" />
            ))}
          </View>
          <LinearGradient
            colors={['rgba(17,24,39,0.35)', 'rgba(17,24,39,0.82)', colors.background]}
            locations={[0, 0.55, 1]}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          />
        </View>

        <View style={styles.identity}>
          {user.avatarUrl ? (
            <Image source={{ uri: user.avatarUrl }} style={styles.avatar} contentFit="cover" />
          ) : (
            <View style={[styles.avatar, styles.avatarFallback]}>
              <Text style={styles.avatarText} numberOfLines={1} adjustsFontSizeToFit>{initials}</Text>
            </View>
          )}
          <View style={styles.usernameRow}>
            <Text style={styles.username}>{user.username ?? 'Unnamed user'}</Text>
          </View>

          {/* Account type and the counts share a line.
              Three stacked rows of small grey text pushed the first film
              below the fold on a short phone, and these three things are
              the same KIND of fact about an account. */}
          <View style={styles.connectionsRow}>
            {/* Tappable, because "Public account" states a rule without
                saying what it is. People were left to infer which of
                their lists a stranger can see from two words. */}
            <TouchableOpacity
              onPress={explainAccountType}
              style={styles.badgeRow}
              hitSlop={8}
              activeOpacity={0.7}
              accessibilityLabel={
                user.isPrivate
                  ? 'Private account. What this means'
                  : 'Public account. What this means'
              }
            >
              <Ionicons
                name={user.isPrivate ? 'lock-closed' : 'earth'}
                size={12}
                color={colors.textMuted}
              />
              <Text style={styles.badgeText}>{user.isPrivate ? 'Private' : 'Public'}</Text>
              <Ionicons name="information-circle-outline" size={13} color={colors.textFaint} />
            </TouchableOpacity>
            <Text style={styles.connectionsDot}>·</Text>
            <TouchableOpacity onPress={() => openConnections('followers')} activeOpacity={0.7}>
              <Text style={styles.connectionsText}>
                <Text style={styles.connectionsValue}>{stats.followerCount}</Text>
                {stats.followerCount === 1 ? ' follower' : ' followers'}
              </Text>
            </TouchableOpacity>
            <Text style={styles.connectionsDot}>·</Text>
            <TouchableOpacity onPress={() => openConnections('following')} activeOpacity={0.7}>
              <Text style={styles.connectionsText}>
                <Text style={styles.connectionsValue}>{stats.followingCount}</Text> following
              </Text>
            </TouchableOpacity>
          </View>


          {/* Where the two of you stand. Messaging needs a follow each way, so
              "Following" on its own is not enough to explain why a
              conversation is or is not available. */}
          {followStatus !== 'self' && (
            <Text style={styles.relationshipText}>
              {followStatus === 'accepted' && followsYou
                ? 'Film Pals — you follow each other, so you can message'
                : followStatus === 'accepted'
                  ? `You follow ${them}. They need to follow you back before you can message.`
                  : followStatus === 'pending'
                    ? 'Follow request sent, waiting for them to accept'
                    : followsYou
                      ? `${user.username ?? 'They'} follows you. Follow back to become Film Pals and message.`
                      : user.isPrivate
                        ? 'Send a request to follow this account'
                        : 'Follow to see more and start messaging'}
            </Text>
          )}

          {followStatus !== 'self' && (
            <View style={styles.actionRow}>
              {busy ? (
                <ActivityIndicator color={colors.primary} style={{ marginTop: 14 }} />
              ) : followStatus === 'accepted' ? (
                <TouchableOpacity style={[styles.followBtn, styles.followingBtn]} onPress={handleUnfollow} activeOpacity={0.8}>
                  <Text style={styles.followingBtnText}>Following</Text>
                </TouchableOpacity>
              ) : followStatus === 'pending' ? (
                <TouchableOpacity style={[styles.followBtn, styles.followingBtn]} onPress={handleUnfollow} activeOpacity={0.8}>
                  <Text style={styles.followingBtnText}>Requested</Text>
                </TouchableOpacity>
              ) : (
                <TouchableOpacity style={styles.followBtn} onPress={handleFollow} activeOpacity={0.8}>
                  <Text style={styles.followBtnText}>{user.isPrivate ? 'Request' : 'Follow'}</Text>
                </TouchableOpacity>
              )}

              {/* The conversation had no door from here at all: a Film Pal's
                  profile told you that you could message them and left you to
                  find the Inbox tab and the right row yourself. */}
              {!busy && followStatus === 'accepted' && followsYou && (
                <TouchableOpacity
                  style={styles.messageBtn}
                  onPress={() =>
                    router.push({
                      pathname: '/inbox/[userId]',
                      params: { userId: clerkId, username: user.username ?? '' },
                    })
                  }
                  activeOpacity={0.8}
                >
                  <Ionicons name="chatbubble-ellipses-outline" size={16} color={colors.primary} />
                  <Text style={styles.messageBtnText}>Message</Text>
                </TouchableOpacity>
              )}
            </View>
          )}
        </View>

        {/* Headline stats */}
        <View style={styles.statsRow}>
          {/* Tappable only where the viewer may actually see the list.
              Watched needs a mutual follow; the count itself stays public
              either way, which is why the tile renders regardless. */}
          {isSelf || isFilmPal ? (
            <TouchableOpacity style={styles.statTile} onPress={() => setFilmsSheet('watched')} activeOpacity={0.7}>
              <Text style={[styles.statValue, stats.watchedCount === 0 && styles.statValueZero]}>{stats.watchedCount}</Text>
              <Text style={styles.statLabel}>Watched</Text>
            </TouchableOpacity>
          ) : (
            <View style={styles.statTile}>
              <Text style={[styles.statValue, stats.watchedCount === 0 && styles.statValueZero]}>{stats.watchedCount}</Text>
              <Text style={styles.statLabel}>Watched</Text>
            </View>
          )}
          <View style={styles.statDivider} />
          {/* The looser bar: whoever can see the watchlist SECTION can
              open the full list. shownWatchlist is the server's answer to
              that question, so the tap follows it rather than re-deriving
              the rule from the relationship. */}
          {shownWatchlist ? (
            <TouchableOpacity style={styles.statTile} onPress={() => setFilmsSheet('watchlist')} activeOpacity={0.7}>
              <Text style={[styles.statValue, stats.watchlistCount === 0 && styles.statValueZero]}>{stats.watchlistCount}</Text>
              <Text style={styles.statLabel}>Watchlist</Text>
            </TouchableOpacity>
          ) : (
            <View style={styles.statTile}>
              <Text style={[styles.statValue, stats.watchlistCount === 0 && styles.statValueZero]}>{stats.watchlistCount}</Text>
              <Text style={styles.statLabel}>Watchlist</Text>
            </View>
          )}
          <View style={styles.statDivider} />
          <View style={styles.statTile}>
            <Text style={[styles.statValue, stats.reviewCount === 0 && styles.statValueZero]}>{stats.reviewCount}</Text>
            <Text style={styles.statLabel}>Reviews</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statTile}>
            <Text style={[styles.statValue, stats.publicPlaylistCount === 0 && styles.statValueZero]}>{stats.publicPlaylistCount}</Text>
            <Text style={styles.statLabel}>Playlists</Text>
          </View>
        </View>

        {/* Private accounts get one explanation, at the top, rather than the
            same padlock repeated under every heading. */}
        {shownPlaylists === null && shownRatings === null ? (
          <View style={styles.privateNotice}>
            <Ionicons name="lock-closed-outline" size={22} color={colors.textFaint} />
            <Text style={styles.privateNoticeText}>
              {isSelf
                ? 'Your account is private, so this is where a visitor stops. Everything below is hidden until you accept them.'
                : `This account is private. Follow ${them} to see what they have been watching, rating and recommending.`}
            </Text>
          </View>
        ) : null}

        {shownWatched && shownWatched.length > 0 ? (
          <View style={styles.section}>
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>Recently watched</Text>
              {/* Same bar as the Watched tile: mutual follow, or yourself.
                  Reaching the section at all implies it, but the gate is
                  repeated rather than assumed -- the two are decided in
                  different places and should not quietly disagree. */}
              {(isSelf || isFilmPal) && (
                <TouchableOpacity
                  onPress={() => setFilmsSheet('watched')}
                  hitSlop={10}
                  activeOpacity={0.7}
                >
                  <Text style={styles.seeAll}>See all {stats.watchedCount}</Text>
                </TouchableOpacity>
              )}
            </View>
            <FlatList
              data={shownWatched}
              horizontal
              keyExtractor={(f) => `w-${f.mediaType ?? 'movie'}-${f.tmdbId}`}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.horizontalList}
              renderItem={({ item }) => (
                <FilmStripCard
                  film={item}
                  meta={stars(item.rating)}
                  lockerStatus={lockerStatusByTitle.get(titleKey(item)) ?? null}
                  onPress={() => setSelected(item)}
                />
              )}
            />
          </View>
        ) : null}

        {shownWatchlist && shownWatchlist.length > 0 ? (
          <View style={styles.section}>
            {/* "See all" beside the heading as well as on the stat tile.
                The tile opened the full list already, but a number in a
                row of four numbers does not look like a way in -- so a
                visitor who wanted more than the first few films had to
                guess. The strip they are already looking at is where the
                question occurs to them. */}
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>Watchlist</Text>
              <TouchableOpacity
                onPress={() => setFilmsSheet('watchlist')}
                hitSlop={10}
                activeOpacity={0.7}
              >
                <Text style={styles.seeAll}>See all {stats.watchlistCount}</Text>
              </TouchableOpacity>
            </View>
            <FlatList
              data={shownWatchlist}
              horizontal
              keyExtractor={(f) => `wl-${f.mediaType ?? 'movie'}-${f.tmdbId}`}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.horizontalList}
              renderItem={({ item }) => (
                <FilmStripCard
                  film={item}
                  // No stars: these are unwatched, so a rating is the rare
                  // exception rather than the thing the row is about.
                  lockerStatus={lockerStatusByTitle.get(titleKey(item)) ?? null}
                  onPress={() => setSelected(item)}
                />
              )}
            />
          </View>
        ) : null}

        {shownRatings && shownRatings.length > 0 ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Rated</Text>
            <FlatList
              data={shownRatings}
              horizontal
              keyExtractor={(f) => `r-${f.mediaType ?? 'movie'}-${f.tmdbId}`}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.horizontalList}
              renderItem={({ item }) => (
                <FilmStripCard
                  film={item}
                  meta={stars(item.rating)}
                  lockerStatus={lockerStatusByTitle.get(titleKey(item)) ?? null}
                  onPress={() => setSelected(item)}
                />
              )}
            />
          </View>
        ) : null}

        {shownComments && shownComments.length > 0 ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Reviews</Text>
            {shownComments.map((c) => (
              <TouchableOpacity
                key={`c-${c.tmdbId}-${String(c.at)}`}
                style={styles.reviewRow}
                onPress={() => setSelected(c)}
                activeOpacity={0.8}
              >
                {c.posterUrl ? (
                  <Image source={{ uri: c.posterUrl }} style={styles.reviewPoster} contentFit="cover" />
                ) : (
                  <View style={[styles.reviewPoster, styles.filmPosterFallback]}>
                    <Ionicons name="film-outline" size={18} color={colors.textFaint} />
                  </View>
                )}
                <View style={styles.reviewBody}>
                  <Text style={styles.reviewFilm} numberOfLines={1}>{c.title ?? 'Unknown film'}</Text>
                  <Text style={styles.reviewText} numberOfLines={3}>{c.comment}</Text>
                </View>
              </TouchableOpacity>
            ))}
          </View>
        ) : null}

        {/* Playlists, only when there are some.
            A heading over the words "No public playlists yet" is two lines
            spent saying nothing: the count above already says none, and
            every other section on this screen simply does not appear when
            it is empty. This one was the odd one out. */}
        {shownPlaylists !== null && shownPlaylists.length > 0 ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Playlists</Text>
            <FlatList
              data={shownPlaylists}
              horizontal
              keyExtractor={(item) => `pl-${item.id}`}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.horizontalList}
              renderItem={({ item }) => (
                <PlaylistCard
                  playlist={item}
                  onPress={() => router.push({ pathname: '/playlist/[id]', params: { id: String(item.id) } })}
                />
              )}
            />
          </View>
        ) : null}

        {/* An account with nothing on it still needs to say so, or the
            screen just stops under the stats.
            The watchlist belongs in this test and was missing from it, so
            somebody with forty-nine films and no ratings was told they
            "hadn't rated or reviewed anything yet" underneath a visible
            row of their films. It is an empty-PROFILE message, not an
            empty-ratings one. */}
        {shownPlaylists !== null &&
        shownPlaylists.length === 0 &&
        (shownWatchlist?.length ?? 0) === 0 &&
        (shownRatings?.length ?? 0) === 0 &&
        (shownComments?.length ?? 0) === 0 &&
        (shownWatched?.length ?? 0) === 0 ? (
          <Text style={styles.quietText}>
            {isSelf
              ? 'Nothing to show yet. Rate a film or make a playlist public and it appears here.'
              : `${user.username ?? 'This person'} hasn’t rated or reviewed anything yet.`}
          </Text>
        ) : null}
      </ScrollView>

      <UserFilmsSheet
        visible={filmsSheet !== null}
        mode={filmsSheet ?? 'watched'}
        clerkId={clerkId}
        username={user.username ?? 'Their'}
        onClose={() => setFilmsSheet(null)}
      />

      {selected && (
        <FilmDetailModal
          visible
          onClose={() => setSelected(null)}
          tmdbId={selected.tmdbId}
          mediaType={asMediaType(selected.mediaType)}
          title={selected.title ?? ''}
          posterUrl={selected.posterUrl ?? ''}
          releaseYear={selected.releaseYear ?? ''}
          overview=""
        />
      )}
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.background },
  centerFill: { alignItems: 'center', justifyContent: 'center', gap: 8 },
  notFoundText: { fontSize: 15, fontFamily: 'Inter_500Medium', color: c.textFaint },
  backLink: { marginTop: 16 },
  backLinkText: { fontSize: 14, fontFamily: 'Inter_600SemiBold', color: c.primary },

  header: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 16, paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: c.border,
  },
  backBtn: { padding: 4, marginRight: 12 },
  headerTitle: { flex: 1, fontSize: 18, fontFamily: 'Inter_700Bold', color: c.text },

  hero: { height: 150, backgroundColor: c.heroBackdrop, overflow: 'hidden' },
  heroPosters: { flexDirection: 'row', height: '100%' },
  heroPoster: { flex: 1, height: '100%', opacity: 0.85 },

  // Pulled up over the hero so the avatar straddles the two.
  identity: { alignItems: 'center', marginTop: -44, paddingBottom: 18, paddingHorizontal: 20 },
  avatar: { width: 88, height: 88, borderRadius: 44, borderWidth: 3, borderColor: c.background },
  avatarFallback: { backgroundColor: c.avatarBg, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontSize: 28, fontFamily: 'Inter_700Bold', color: c.avatarFg },
  badgeRow: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 6 },
  badgeText: { fontSize: 12, fontFamily: 'Inter_500Medium', color: c.textMuted },

  connectionsRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10 },
  connectionsText: { fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textMuted },
  connectionsValue: { fontFamily: 'Inter_700Bold', color: c.text },
  connectionsDot: { fontSize: 13, color: c.iconFaint },

  relationshipText: {
    fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textMuted,
    textAlign: 'center', marginTop: 10, paddingHorizontal: 24, lineHeight: 18,
  },
  usernameRow: { flexDirection: 'row', alignItems: 'center', marginTop: 12 },
  username: { fontSize: 19, fontFamily: 'Inter_700Bold', color: c.text },



  actionRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  followBtn: {
    marginTop: 16, backgroundColor: c.primary,
    paddingHorizontal: 28, paddingVertical: 9, borderRadius: 20,
  },
  followBtnText: { fontSize: 14, fontFamily: 'Inter_600SemiBold', color: c.onColor },
  followingBtn: { backgroundColor: c.surfaceAlt, borderWidth: 1, borderColor: c.border },
  followingBtnText: { fontSize: 14, fontFamily: 'Inter_600SemiBold', color: c.textStrong },
  messageBtn: {
    marginTop: 16, flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 18, paddingVertical: 9, borderRadius: 20,
    borderWidth: 1, borderColor: c.primary,
  },
  messageBtnText: { fontSize: 14, fontFamily: 'Inter_600SemiBold', color: c.primary },

  statsRow: {
    flexDirection: 'row', alignItems: 'center',
    marginHorizontal: 20, paddingVertical: 16,
    backgroundColor: c.surfaceSubtle, borderRadius: 14,
  },
  statTile: { flex: 1, alignItems: 'center' },
  statValue: { fontSize: 20, fontFamily: 'Inter_700Bold', color: c.text },
  /* A zero is still worth showing -- it says the list exists and is empty
     -- but at full weight four of them read as four facts about somebody
     rather than as a blank profile. */
  statValueZero: { color: c.textFaint },
  statLabel: { fontSize: 12, fontFamily: 'Inter_400Regular', color: c.textFaint, marginTop: 2 },
  statDivider: { width: 1, height: 32, backgroundColor: c.border },

  section: { marginTop: 28 },
  sectionTitle: { fontSize: 15, fontFamily: 'Inter_700Bold', color: c.text, paddingHorizontal: 20, marginBottom: 12 },
  /* Heading and its "see all" on one line. The title keeps its own
     paddingHorizontal, so this row pads only on the right. */
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingRight: 20,
  },
  seeAll: {
    fontSize: 13,
    fontFamily: 'Inter_600SemiBold',
    color: c.primary,
    marginBottom: 12,
  },
  horizontalList: { paddingHorizontal: 20, gap: 12 },
  emptyText: { fontSize: 14, fontFamily: 'Inter_400Regular', color: c.textFaint, paddingHorizontal: 20 },
  quietText: {
    fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textFaint,
    paddingHorizontal: 20, marginTop: 28, textAlign: 'center', lineHeight: 19,
  },

  filmCard: { width: 96 },
  filmPoster: { width: 96, height: 144, borderRadius: 8, backgroundColor: c.surfaceAlt },
  filmPosterFallback: { alignItems: 'center', justifyContent: 'center' },
  filmTitle: { fontSize: 12, fontFamily: 'Inter_600SemiBold', color: c.text, marginTop: 6 },
  filmMeta: { fontSize: 11, fontFamily: 'Inter_500Medium', color: c.star, marginTop: 1 },

  reviewRow: {
    flexDirection: 'row', gap: 12,
    marginHorizontal: 20, marginBottom: 12,
    padding: 12, borderRadius: 12, backgroundColor: c.surfaceSubtle,
  },
  reviewPoster: { width: 44, height: 66, borderRadius: 6, backgroundColor: c.surfaceAlt },
  reviewBody: { flex: 1 },
  reviewFilm: { fontSize: 13, fontFamily: 'Inter_700Bold', color: c.text },
  reviewText: { fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textBody, marginTop: 3, lineHeight: 18 },

  privateNotice: {
    marginHorizontal: 20, marginTop: 24, padding: 20, borderRadius: 12,
    backgroundColor: c.surfaceSubtle, alignItems: 'center', gap: 10,
  },
  privateNoticeText: { fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textMuted, textAlign: 'center', lineHeight: 19 },
});
