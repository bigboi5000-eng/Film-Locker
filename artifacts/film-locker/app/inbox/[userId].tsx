import React, { useCallback, useState, useEffect, useRef, useMemo } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity,
  ActivityIndicator, Alert, Platform, ScrollView, Animated,
} from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Swipeable } from 'react-native-gesture-handler';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuth } from '@clerk/expo';
import {
  useGetNotificationThread,
  useSendConversationMessage,
  useAddMovie,
  useFollowUser,
  getGetNotificationThreadQueryKey,
  getGetConversationsQueryKey,
  getGetFollowsQueryKey,
  getListMoviesQueryKey,
  type ConversationFeedItem,
  type ConversationMessageContent,
} from '@workspace/api-client-react';
import { FilmDetailModal } from '@/components/FilmDetailModal';
import { describeApiError } from '@/lib/apiErrors';
import { suggestionsFor } from '@/lib/chatSuggestions';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import { useColors } from '@/hooks/useColors';
import { LockerBadge } from '@/components/LockerBadge';
import { useLockerStatusByTitle, titleKey, asMediaType } from '@/hooks/useLockerTitles';
import type { Palette } from '@/constants/colors';

// Top row — ordered by how likely each is to be someone's go-to reaction to
// a friend's film pick (warm/positive first, niche ones toward the end).
// Scrollable like the phrase rows below, since the personalised reordering
// (last-used floats to the front) means the "front" position changes.
const EMOJI_KEYS = ['❤️', '😂', '😍', '😭', '🤪', '🤓', '🤯', '👍', '🤌', '👎'] as const;
const LAST_EMOJI_STORAGE_KEY = 'film-locker:lastReactionEmoji';

const WATCHED_IT = 'Watched it!';

/** Height of a contextual suggestion chip, and so of the strip holding them. */
const CHIP_H = 34;

// The composer's rows, in order.
//
// These used to be one flat list of catchphrases sliced into rows of seven,
// which put "What did you think?" next to "I am Groot" and buried the two
// phrases that start a conversation somewhere in the middle. Grouping them by
// what they are for makes the keyboard answer a question — am I asking
// something, replying to something, or being silly — instead of making people
// scan twenty-five keys for the one they want.
//
// The point of the first two rows is asking a friend what to watch and
// getting a usable answer back: "What are you feeling like?" → "Something
// scary" is a whole exchange in two taps, which the old layout could not
// express at all.
//
// Every phrase here must exist in the ConversationMessageContent enum in
// openapi.yaml — that enum is enforced server-side, so anything missing from
// it is rejected on send no matter what this file says.
const PHRASE_ROWS: ReadonlyArray<{ keys: readonly string[] }> = [
  {
    keys: [
      'What are you feeling like?',
      'Any recommendations?',
      'What should I watch tonight?',
      'Seen anything good lately?',
      'Have you watched it yet?',
      'What did you think?',
      'Is it worth watching?',
    ],
  },
  {
    keys: [
      // Yes and No lead this row: the row above is mostly closed
      // questions, and answering one used to mean hunting for a film
      // quote that happened to mean yes.
      'Yes',
      'No',
      WATCHED_IT,
      'Loved it!',
      'This was great!',
      'Not for me this one',
      'Thank you!',
      // Genre answers — the natural reply to "What are you feeling like?"
      'Something funny',
      'Something scary',
      'Something easy',
      'Anything but horror',
      'Comedy',
      'Horror',
      'Action',
      'Drama',
      'Thriller',
      'Sci-fi',
      'Documentary',
    ],
  },
  {
    keys: [
      'Fool of a Took!',
      'Prestige Worldwide',
      'I miss your whispering eye',
      'Aim for the bushes',
      'Read a f***ing book',
      "I'll be back",
      'Why so serious?',
      "You can't handle the truth!",
      'May the Force be with you',
      "Here's looking at you, kid",
    ],
  },
  {
    keys: [
      'You shall not pass!',
      'I am Groot',
      'Say hello to my little friend!',
      'Life is like a box of chocolates',
      'To infinity and beyond!',
      'Nobody puts Baby in a corner',
      'Great Scott!',
      'Hey, why you so sweaty?',
      'Watching Cops',
    ],
  },
];

const LAST_QUOTE_STORAGE_KEY = 'film-locker:lastQuoteByRow';

function formatRelative(date: Date): string {
  const diff = Date.now() - date.getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString();
}

// ── Message composer — emoji top row + horizontally-scrolling rows of
// movie-catchphrase keys, styled to read as an actual keyboard popup rather
// than a row of chat-style pills. Rendered inline (not a Modal) inside an
// Animated.View the screen animates open/closed, so — like a real keyboard
// appearing — the chat feed above it shrinks to make room instead of being
// covered, and whatever you're about to send stays visible. Opens either
// from the bottom "Send a message" bar (standalone) or from a specific
// film's React button / swipe-to-reply gesture (targeted — replyTarget set). ──

function ComposerPanel({
  replyTarget,
  onSelect,
  onClose,
  disabled,
  bottomInset,
}: {
  replyTarget: { id: number; filmTitle: string } | null;
  onSelect: (content: ConversationMessageContent) => void;
  onClose: () => void;
  disabled?: boolean;
  bottomInset: number;
}) {
  const colors = useColors();
  const kStyles = useThemedStyles(makeKStyles);
  // Personalisation only — which emoji sits first — so it's a device-local
  // preference, not something worth round-tripping to the server for.
  const [lastEmoji, setLastEmoji] = useState<(typeof EMOJI_KEYS)[number] | null>(null);

  // Same idea for the phrase rows, but kept strictly per-row: the last
  // phrase used within a given row floats to that row's front, without
  // ever pulling it into a different row or reordering rows that weren't
  // touched. Keyed by row index since PHRASE_ROWS membership is fixed.
  const [lastQuoteByRow, setLastQuoteByRow] = useState<Record<number, string>>({});

  useEffect(() => {
    AsyncStorage.getItem(LAST_EMOJI_STORAGE_KEY).then((stored) => {
      if (stored && (EMOJI_KEYS as readonly string[]).includes(stored)) {
        setLastEmoji(stored as (typeof EMOJI_KEYS)[number]);
      }
    });
    AsyncStorage.getItem(LAST_QUOTE_STORAGE_KEY).then((stored) => {
      if (!stored) return;
      try {
        const parsed = JSON.parse(stored) as Record<number, string>;
        setLastQuoteByRow(parsed);
      } catch {
        // Ignore malformed/stale storage — falls back to default row order.
      }
    });
  }, []);

  const orderedEmojis = lastEmoji
    ? [lastEmoji, ...EMOJI_KEYS.filter((e) => e !== lastEmoji)]
    : EMOJI_KEYS;

  const orderedPhraseRows = PHRASE_ROWS.map((row, rowIndex) => {
    const last = lastQuoteByRow[rowIndex];
    const keys =
      last && row.keys.includes(last)
        ? [last, ...row.keys.filter((p) => p !== last)]
        : [...row.keys];
    return { keys };
  });

  const handleEmojiPress = useCallback((emoji: (typeof EMOJI_KEYS)[number]) => {
    setLastEmoji(emoji);
    void AsyncStorage.setItem(LAST_EMOJI_STORAGE_KEY, emoji);
    onSelect(emoji);
  }, [onSelect]);

  const handleQuotePress = useCallback((phrase: string, rowIndex: number) => {
    setLastQuoteByRow((prev) => {
      const next = { ...prev, [rowIndex]: phrase };
      void AsyncStorage.setItem(LAST_QUOTE_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
    onSelect(phrase as ConversationMessageContent);
  }, [onSelect]);

  return (
    <View style={kStyles.sheet}>
      <ScrollView
        showsVerticalScrollIndicator={false}
        bounces={false}
        contentContainerStyle={{ paddingBottom: bottomInset + 12 }}
      >
        <View style={kStyles.header}>
          <Text style={kStyles.headerTitle} numberOfLines={1}>
            {replyTarget ? `Reply to "${replyTarget.filmTitle}"` : 'New message'}
          </Text>
          <TouchableOpacity onPress={onClose} style={kStyles.closeBtn} hitSlop={8}>
            <Ionicons name="close" size={20} color={colors.textMuted} />
          </TouchableOpacity>
        </View>

        {/* Emoji row — the keyboard's top row. Scrollable, and reordered so
            whichever emoji you used last sits first — easy to get back to
            your go-to reaction without hunting for it. */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={kStyles.emojiRow}
        >
          {orderedEmojis.map((emoji) => (
            <TouchableOpacity
              key={emoji}
              onPress={() => handleEmojiPress(emoji)}
              disabled={disabled}
              activeOpacity={0.6}
              style={kStyles.emojiKey}
            >
              <Text style={kStyles.emojiText}>{emoji}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>

        {/* Phrase "keys" — where the letters would be, one horizontally
            scrolling row per category. Each row independently floats its own
            last-used phrase to the front — rows never mix, so a genre reply
            can't drift up into the questions. The rows are no longer
            captioned: the phrases read as what they are, and three headings
            above a keyboard was more furniture than help. */}
        {orderedPhraseRows.map((row, rowIndex) => (
          <View key={rowIndex}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={kStyles.quoteRow}
            >
              {row.keys.map((phrase) => {
                const isWatched = phrase === WATCHED_IT;
                return (
                  <TouchableOpacity
                    key={phrase}
                    style={kStyles.quoteKey}
                    onPress={() => handleQuotePress(phrase, rowIndex)}
                    disabled={disabled}
                    activeOpacity={0.7}
                  >
                    {isWatched && (
                      <Ionicons
                        name="checkmark-circle"
                        size={13}
                        color={colors.successStrong}
                        style={{ marginRight: 4 }}
                      />
                    )}
                    <Text style={kStyles.quoteText}>{phrase}</Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const makeKStyles = (c: Palette) => StyleSheet.create({
  sheet: {
    flex: 1,
    backgroundColor: c.bubbleOther, // keyboard-body grey, not white
  },
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 16, paddingVertical: 10,
  },
  headerTitle: { flex: 1, fontSize: 14, fontFamily: 'Inter_600SemiBold', color: c.text },
  closeBtn: { padding: 4, marginLeft: 8 },

  // Emoji row — plain glyphs on the grey body, no key background, matching
  // how a real keyboard's emoji/symbol row sits directly on the keyboard.
  emojiRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 8, paddingVertical: 10, gap: 14,
  },
  emojiKey: { padding: 6, borderRadius: 10 },
  emojiText: { fontSize: 28 },

  // Catchphrase rows — each phrase gets a white key-cap (unlike single-glyph
  // keys, multi-word phrases need a visible boundary to read as one "key").
  quoteRow: { paddingHorizontal: 8, paddingVertical: 5, gap: 6 },
  quoteKey: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: c.background,
    paddingHorizontal: 12, paddingVertical: 10,
    borderRadius: 8,
    shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.08, shadowRadius: 1,
    elevation: 1,
  },
  quoteText: { fontSize: 13, fontFamily: 'Inter_500Medium', color: c.text },
});

// ── Recommendation card — a film shared in the thread, from either side.
// Wrapped in a Swipeable by the caller so swiping it opens the composer
// targeted at this specific film ("swipe to reply"). The per-film React
// button is the non-gesture alternative that does the same thing. ──

function RecommendationCard({
  item,
  isMine,
  onOpenReply,
  onAddToWatchlist,
  onOpenFilm,
}: {
  item: ConversationFeedItem;
  isMine: boolean;
  onOpenReply: (item: ConversationFeedItem) => void;
  onAddToWatchlist: (item: ConversationFeedItem) => void;
  onOpenFilm: (item: ConversationFeedItem) => void;
}) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  // Someone sending you a film is the point at which you most want to know
  // what it is, and the only thing on offer used to be adding it unseen.
  // Tapping the poster or the title opens the full sheet instead.
  const canOpen = item.tmdbId != null;
  const open = () => onOpenFilm(item);

  // Somebody recommending a film you already have is common — it is why
  // they thought of you. Offering "Add to Watchlist" for it does nothing,
  // because the server drops a duplicate, and says nothing either.
  const lockerStatusByTitle = useLockerStatusByTitle();
  const lockerStatus = item.tmdbId != null
    ? lockerStatusByTitle.get(titleKey({ tmdbId: item.tmdbId, mediaType: item.mediaType })) ?? null
    : null;

  return (
    <View style={[styles.filmCard, isMine ? styles.filmCardMine : styles.filmCardTheirs]}>
      <TouchableOpacity onPress={open} disabled={!canOpen} activeOpacity={0.8}>
        <Image source={{ uri: item.posterUrl! }} style={styles.poster} contentFit="cover" transition={200} />
        <LockerBadge status={lockerStatus} size={18} />
      </TouchableOpacity>
      <View style={styles.filmInfo}>
        {/* The text block opens the film; the action row below is a sibling
            rather than nested inside it, so Add and React keep their own
            taps instead of competing with this one. */}
        <TouchableOpacity onPress={open} disabled={!canOpen} activeOpacity={0.7}>
          <Text style={styles.filmMeta}>{isMine ? 'You recommended' : 'Recommended'}</Text>
          <Text style={styles.filmTitle}>{item.filmTitle}</Text>
          <Text style={styles.time}>{formatRelative(new Date(item.createdAt))}</Text>
        </TouchableOpacity>

        <View style={styles.actionRow}>
          {!isMine && (
            lockerStatus ? (
              // Tapping the poster or the title already opens the film, so
              // this says where it is rather than adding a second way in.
              <TouchableOpacity style={styles.reactBtn} onPress={open} disabled={!canOpen} activeOpacity={0.8}>
                <Ionicons
                  name={lockerStatus === 'watched' ? 'checkmark-circle' : 'bookmark'}
                  size={13}
                  color={lockerStatus === 'watched' ? colors.success : colors.star}
                  style={{ marginRight: 4 }}
                />
                <Text style={styles.reactBtnPromptText}>
                  {lockerStatus === 'watched' ? 'Watched' : 'In your watchlist'}
                </Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                style={styles.addBtn}
                onPress={() => onAddToWatchlist(item)}
                activeOpacity={0.8}
              >
                <Ionicons name="bookmark-outline" size={13} color={colors.onColor} style={{ marginRight: 4 }} />
                <Text style={styles.addBtnText}>Add to Watchlist</Text>
              </TouchableOpacity>
            )
          )}

          {/* Opens the composer targeted at this film — same result as
              swiping the card. */}
          <TouchableOpacity
            style={styles.reactBtn}
            onPress={() => onOpenReply(item)}
            activeOpacity={0.8}
          >
            <Ionicons name="happy-outline" size={14} color={colors.textMuted} style={{ marginRight: 4 }} />
            <Text style={styles.reactBtnPromptText}>React</Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

// ── Chat bubble — a reaction/message, right-aligned + blue when sent by the
// viewer, left-aligned + grey otherwise. Shows a quoted reply preview above
// the text when it targets a specific film. ──

function MessageBubble({ item, isMine }: { item: ConversationFeedItem; isMine: boolean }) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={[styles.bubbleRow, isMine ? styles.bubbleRowMine : styles.bubbleRowTheirs]}>
      <View style={[styles.bubble, isMine ? styles.bubbleMine : styles.bubbleTheirs]}>
        {item.replyToFilmTitle && (
          <View style={styles.replyPreview}>
            <Ionicons name="arrow-undo" size={11} color={isMine ? colors.primarySofter : colors.textMuted} />
            <Text
              style={[styles.replyPreviewText, isMine && styles.replyPreviewTextMine]}
              numberOfLines={1}
            >
              {item.replyToFilmTitle}
            </Text>
          </View>
        )}
        <Text style={[styles.bubbleText, isMine && styles.bubbleTextMine]}>{item.content}</Text>
      </View>
      <Text style={styles.bubbleTime}>{formatRelative(new Date(item.createdAt))}</Text>
    </View>
  );
}

/**
 * A playlist somebody sent, in the thread.
 *
 * Styled as a bubble rather than as a film card: it is a pointer to a list,
 * not a film with a poster, and borrowing the recommendation card would
 * promise artwork there is none of. Tapping opens the list — which works
 * for the recipient even when it is private, because being sent it is what
 * grants them access.
 */
function PlaylistCard({ item, isMine }: { item: ConversationFeedItem; isMine: boolean }) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const name = item.playlistName ?? 'a playlist';

  return (
    <View style={[styles.bubbleRow, isMine ? styles.bubbleRowMine : styles.bubbleRowTheirs]}>
      <TouchableOpacity
        style={[styles.bubble, isMine ? styles.bubbleMine : styles.bubbleTheirs, styles.playlistBubble]}
        onPress={() => item.playlistId && router.push(`/playlist/${item.playlistId}`)}
        disabled={!item.playlistId}
        activeOpacity={0.8}
      >
        <Ionicons
          name="list-outline"
          size={16}
          color={isMine ? colors.onColor : colors.primary}
        />
        <View style={{ flex: 1 }}>
          <Text style={[styles.bubbleText, isMine && styles.bubbleTextMine]} numberOfLines={2}>
            {name}
          </Text>
          <Text
            style={[styles.playlistHint, isMine && styles.playlistHintMine]}
          >
            {isMine ? 'Playlist sent' : 'Tap to open the playlist'}
          </Text>
        </View>
      </TouchableOpacity>
      <Text style={styles.bubbleTime}>{formatRelative(new Date(item.createdAt))}</Text>
    </View>
  );
}

// ── Wraps a recommendation card so swiping it right opens the composer
// pre-targeted at that film ("swipe to reply"). ──

function SwipeToReplyRow({
  onReply,
  children,
}: {
  onReply: () => void;
  children: React.ReactNode;
}) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const ref = useRef<Swipeable>(null);

  return (
    <Swipeable
      ref={ref}
      leftThreshold={36}
      overshootLeft={false}
      renderLeftActions={() => (
        <View style={styles.swipeReplyHint}>
          <Ionicons name="arrow-undo" size={20} color={colors.primary} />
        </View>
      )}
      onSwipeableWillOpen={() => {
        if (Platform.OS !== 'web') Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        onReply();
        ref.current?.close();
      }}
    >
      {children}
    </Swipeable>
  );
}

export default function InboxThreadScreen() {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const { userId, username } = useLocalSearchParams<{ userId: string; username: string }>();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { userId: myClerkId } = useAuth();

  const [sending, setSending] = useState(false);
  const [replyTarget, setReplyTarget] = useState<{ id: number; filmTitle: string } | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);

  /**
   * The film whose detail sheet is open, if any.
   *
   * A thread item carries only the id, title and poster, which is all the
   * sheet needs to start: it fetches the rest by TMDB id, and the year and
   * synopsis fill in as that lands.
   */
  const [openFilm, setOpenFilm] = useState<ConversationFeedItem | null>(null);

  // Animates the panel's height open/closed, like a real keyboard sliding
  // up — the chat feed above it (flex: 1) shrinks to make room rather than
  // the panel covering it, so whatever's being sent stays visible.
  const composerHeight = useRef(new Animated.Value(0)).current;
  const COMPOSER_OPEN_HEIGHT = 330;

  useEffect(() => {
    Animated.timing(composerHeight, {
      toValue: composerOpen ? COMPOSER_OPEN_HEIGHT + insets.bottom : 0,
      duration: 220,
      useNativeDriver: false, // height isn't supported by the native driver
    }).start();
  }, [composerOpen, insets.bottom, composerHeight]);

  const { data, isLoading } = useGetNotificationThread(userId!, {
    query: { queryKey: getGetNotificationThreadQueryKey(userId!), enabled: !!userId },
  });

  // Loading this thread marks its messages/recommendations as read on the
  // server as a side effect — refresh the bell-badge query once so the
  // unread count clears immediately instead of waiting for its next poll.
  const readInvalidatedRef = useRef(false);
  useEffect(() => {
    if (!data || readInvalidatedRef.current) return;
    readInvalidatedRef.current = true;
    void queryClient.invalidateQueries({ queryKey: getGetConversationsQueryKey() });
  }, [data, queryClient]);

  const { mutateAsync: sendMessage } = useSendConversationMessage();
  const { mutateAsync: addMovie } = useAddMovie();
  const { mutateAsync: followUser } = useFollowUser();
  const [following, setFollowing] = useState(false);

  const feed = data?.feed ?? [];
  const feedDesc = [...feed].reverse(); // inverted FlatList wants newest-first

  /**
   * The two or three phrases that follow from whatever was last said.
   *
   * Everything this needs is already on screen: the newest item, who sent
   * it, and -- for a recommendation -- whether the film is in the viewer's
   * locker, which is what separates "Watched it!" from a silly offer.
   */
  const threadLocker = useLockerStatusByTitle();
  const suggestions = useMemo(() => {
    const latest = feed.length > 0 ? feed[feed.length - 1]! : null;
    const status =
      latest?.tmdbId != null
        ? threadLocker.get(titleKey({ tmdbId: latest.tmdbId, mediaType: latest.mediaType })) ?? null
        : null;
    return suggestionsFor({
      latest,
      meId: myClerkId ?? undefined,
      watched: status === 'watched',
    });
  }, [feed, threadLocker, myClerkId]);
  const sender = data?.sender;
  /**
   * Whether this thread can be written in.
   *
   * Messaging is Film Pals only -- an accepted follow BOTH ways -- while
   * recommending a film needs only a one-way follow. So the person on the
   * receiving end of a recommendation from somebody they do not follow
   * can be sent films and cannot answer, which is a reasonable rule and
   * was a baffling experience: the composer was shown to everybody and
   * the send failed with "Could not send that".
   *
   * Defaults to true while the thread is still loading, so the composer
   * does not flicker into a follow prompt and back for the usual case.
   */
  const canMessage = data?.canMessage ?? true;
  const yourFollow = data?.yourFollow ?? 'none';
  const displayName = sender?.username ?? username ?? 'User';
  const initials = (sender?.displayInitials || displayName).slice(0, 5).toUpperCase();
  const recommendationCount = feed.filter((f) => f.type === 'recommendation').length;

  // Both openers are no-ops without permission. Swiping a card to reply
  // reaches the first of these, so gating only the composer BAR would
  // still leave a way to open a panel that cannot send.
  const openReplyTo = useCallback((item: ConversationFeedItem) => {
    if (!canMessage) return;
    setReplyTarget({ id: item.id, filmTitle: item.filmTitle ?? '' });
    setComposerOpen(true);
  }, [canMessage]);

  const openStandalone = useCallback(() => {
    if (!canMessage) return;
    setReplyTarget(null);
    setComposerOpen(true);
  }, [canMessage]);

  /** Follow them back, which is what turns this thread into a conversation. */
  const handleFollowBack = useCallback(async () => {
    if (!userId) return;
    setFollowing(true);
    try {
      await followUser({ data: { followeeId: userId } });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: getGetNotificationThreadQueryKey(userId) }),
        queryClient.invalidateQueries({ queryKey: getGetFollowsQueryKey() }),
      ]);
    } catch (err) {
      const d = describeApiError(err, { action: 'follow this person' });
      Alert.alert(d.title, d.message);
    } finally {
      setFollowing(false);
    }
  }, [userId, followUser, queryClient]);

  const handleSelect = useCallback(
    async (content: ConversationMessageContent) => {
      if (!userId) return;
      if (Platform.OS !== 'web') Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setSending(true);
      try {
        await sendMessage({
          userId,
          data: { content, replyToNotificationId: replyTarget?.id ?? null },
        });
        await queryClient.invalidateQueries({ queryKey: getGetNotificationThreadQueryKey(userId) });
        await queryClient.invalidateQueries({ queryKey: getGetConversationsQueryKey() });
        setComposerOpen(false);
        setReplyTarget(null);
      } catch (err) {
        // The server says exactly what is wrong -- "You can only message
        // Film Pals -- people you follow who follow you back" -- and this
        // used to replace it with "Could not send that".
        const d = describeApiError(err, { action: 'send that message' });
        Alert.alert(d.title, d.message);
      } finally {
        setSending(false);
      }
    },
    [sendMessage, queryClient, userId, replyTarget]
  );

  const handleAddToWatchlist = useCallback(
    async (item: ConversationFeedItem) => {
      if (Platform.OS !== 'web') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      try {
        await addMovie({
          data: {
            tmdbId: item.tmdbId!,
            mediaType: asMediaType(item.mediaType),
            title: item.filmTitle!,
            releaseYear: '',
            posterUrl: item.posterUrl!,
            overview: '',
          },
        });
        await queryClient.invalidateQueries({ queryKey: getListMoviesQueryKey() });
        Alert.alert('Added!', `"${item.filmTitle}" is now in your Watchlist.`);
      } catch (err: any) {
        if (err?.message?.includes('duplicate') || err?.status === 409) {
          Alert.alert('Already saved', `"${item.filmTitle}" is already in your Watchlist.`);
        } else {
          Alert.alert('Error', 'Could not add this film.');
        }
      }
    },
    [addMovie, queryClient]
  );

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn} activeOpacity={0.7}>
          <Ionicons name="chevron-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.headerCenter}
          onPress={() => router.push(`/user/${userId}`)}
          activeOpacity={0.7}
        >
          {sender?.avatarUrl ? (
            <Image source={{ uri: sender.avatarUrl }} style={styles.headerAvatar} contentFit="cover" />
          ) : (
            <View style={[styles.headerAvatar, styles.headerAvatarFallback]}>
              <Text style={styles.headerAvatarText} numberOfLines={1} adjustsFontSizeToFit>{initials}</Text>
            </View>
          )}
          <View>
            <Text style={styles.headerName}>{displayName}</Text>
            <Text style={styles.headerSub}>{recommendationCount} recommendation{recommendationCount !== 1 ? 's' : ''}</Text>
          </View>
        </TouchableOpacity>
      </View>

      {isLoading ? (
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : (
        <FlatList
          data={feedDesc}
          inverted
          keyExtractor={(item) => `${item.type}-${item.id}`}
          renderItem={({ item }) => {
            const isMine = item.fromUserId === myClerkId;
            if (item.type === 'playlist') {
              return <PlaylistCard item={item} isMine={isMine} />;
            }
            if (item.type === 'recommendation') {
              return (
                <SwipeToReplyRow onReply={() => openReplyTo(item)}>
                  <RecommendationCard
                    item={item}
                    isMine={isMine}
                    onOpenReply={openReplyTo}
                    onAddToWatchlist={handleAddToWatchlist}
                    onOpenFilm={setOpenFilm}
                  />
                </SwipeToReplyRow>
              );
            }
            return <MessageBubble item={item} isMine={isMine} />;
          }}
          ListEmptyComponent={
            <View style={styles.empty}>
              <Ionicons name="film-outline" size={48} color={colors.iconFaint} />
              <Text style={styles.emptyText}>No messages with this person yet. Say hi below.</Text>
            </View>
          }
          contentContainerStyle={
            feedDesc.length === 0
              ? { flex: 1 }
              : { padding: 16, gap: 12 }
          }
        />
      )}

      {/* What follows from the last message. Additive: the composer's own
          rows are untouched below, so a wrong guess here costs a tap. */}
      {canMessage && !composerOpen && suggestions.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          style={styles.suggestScroll}
          contentContainerStyle={styles.suggestRow}
        >
          {suggestions.map((phrase) => (
            <TouchableOpacity
              key={phrase}
              style={styles.suggestChip}
              onPress={() => handleSelect(phrase)}
              activeOpacity={0.8}
              disabled={sending}
            >
              <Text style={styles.suggestChipText}>{phrase}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      )}

      {/* Either the composer, or why there isn't one.
          A bar that opens a panel that cannot send is worse than no bar:
          it reads as the app being broken rather than as a rule. */}
      {canMessage ? (
        /* Standalone composer bar — lets either person send a canned
           message even when no recommendation exists between them yet. */
        <View style={[styles.composerBar, { paddingBottom: composerOpen ? 10 : insets.bottom + 10 }]}>
          <TouchableOpacity style={styles.composerBtn} onPress={openStandalone} activeOpacity={0.8}>
            <Ionicons name="happy-outline" size={16} color={colors.textMuted} style={{ marginRight: 8 }} />
            <Text style={styles.composerBtnText}>Send a message…</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <View style={[styles.palsBar, { paddingBottom: insets.bottom + 12 }]}>
          <Ionicons name="people-outline" size={18} color={colors.primary} />
          <Text style={styles.palsText}>
            {yourFollow === 'accepted'
              ? `You follow ${displayName}. You'll be able to message once they follow you back.`
              : yourFollow === 'pending'
                ? `Follow request sent. You'll be able to message once ${displayName} accepts and follows you back.`
                : `Messages are between Film Pals — people who follow each other. Follow ${displayName} back to start a conversation.`}
          </Text>
          {yourFollow === 'none' && (
            <TouchableOpacity
              style={styles.palsBtn}
              onPress={handleFollowBack}
              activeOpacity={0.85}
              disabled={following}
            >
              {following ? (
                <ActivityIndicator size="small" color={colors.onColor} />
              ) : (
                <Text style={styles.palsBtnText}>Follow back</Text>
              )}
            </TouchableOpacity>
          )}
        </View>
      )}

      {/* Grows open beneath the bar, pushing the chat feed above it up —
          the "keyboard" panel itself. */}
      <Animated.View style={{ height: composerHeight, overflow: 'hidden' }}>
        <ComposerPanel
          replyTarget={replyTarget}
          onSelect={handleSelect}
          onClose={() => { setComposerOpen(false); setReplyTarget(null); }}
          disabled={sending}
          bottomInset={insets.bottom}
        />
      </Animated.View>

      {/* The sheet for a film tapped in the thread. Only mounted while one is
          open, so it refetches for whichever film was picked rather than
          holding the first one's data. The year and synopsis come from its
          own lookup — a thread item carries neither. */}
      {openFilm?.tmdbId != null && (
        <FilmDetailModal
          visible
          onClose={() => setOpenFilm(null)}
          tmdbId={openFilm.tmdbId}
          mediaType={asMediaType(openFilm.mediaType)}
          title={openFilm.filmTitle ?? ''}
          posterUrl={openFilm.posterUrl ?? ''}
          releaseYear=""
          overview=""
        />
      )}
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.background },

  header: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 16, paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: c.border,
  },
  backBtn: { padding: 4, marginRight: 8 },
  headerCenter: { flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 },
  headerAvatar: { width: 38, height: 38, borderRadius: 19 },
  headerAvatarFallback: { backgroundColor: c.avatarBg, alignItems: 'center', justifyContent: 'center' },
  headerAvatarText: { fontSize: 13, fontFamily: 'Inter_700Bold', color: c.avatarFg },
  headerName: { fontSize: 16, fontFamily: 'Inter_600SemiBold', color: c.text },
  headerSub: { fontSize: 12, fontFamily: 'Inter_400Regular', color: c.textFaint },

  centered: { flex: 1, alignItems: 'center', justifyContent: 'center' },

  filmCard: {
    flexDirection: 'row', gap: 14,
    backgroundColor: c.background, paddingVertical: 12,
    maxWidth: '85%',
  },
  filmCardMine: { alignSelf: 'flex-end' },
  filmCardTheirs: { alignSelf: 'flex-start' },
  poster: { width: 80, height: 120, borderRadius: 8, flexShrink: 0 },
  filmInfo: { flex: 1 },
  filmMeta: { fontSize: 11, fontFamily: 'Inter_600SemiBold', color: c.textFaint, textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 2 },
  filmTitle: { fontSize: 16, fontFamily: 'Inter_600SemiBold', color: c.text, marginBottom: 4 },
  time: { fontSize: 12, fontFamily: 'Inter_400Regular', color: c.textFaint, marginBottom: 10 },

  actionRow: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },

  addBtn: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: c.primary, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8,
  },
  addBtnText: { fontSize: 12, fontFamily: 'Inter_600SemiBold', color: c.onColor },

  reactBtn: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: c.surfaceAlt, borderWidth: 1, borderColor: c.border,
    paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8,
  },
  reactBtnPromptText: { fontSize: 12, fontFamily: 'Inter_600SemiBold', color: c.textMuted },

  swipeReplyHint: {
    width: 64, alignItems: 'center', justifyContent: 'center',
  },

  bubbleRow: { maxWidth: '78%' },
  bubbleRowMine: { alignSelf: 'flex-end', alignItems: 'flex-end' },
  bubbleRowTheirs: { alignSelf: 'flex-start', alignItems: 'flex-start' },
  bubble: {
    borderRadius: 16,
    paddingHorizontal: 14, paddingVertical: 9,
  },
  bubbleMine: { backgroundColor: c.primary, borderBottomRightRadius: 4 },
  bubbleTheirs: { backgroundColor: c.bubbleOther, borderBottomLeftRadius: 4 },
  bubbleText: { fontSize: 15, fontFamily: 'Inter_500Medium', color: c.text },
  bubbleTextMine: { color: c.onColor },
  playlistBubble: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  playlistHint: { fontSize: 11, fontFamily: 'Inter_400Regular', color: c.textMuted, marginTop: 2 },
  playlistHintMine: { color: c.primarySofter },
  bubbleTime: { fontSize: 11, fontFamily: 'Inter_400Regular', color: c.textFaint, marginTop: 3, marginHorizontal: 4 },

  replyPreview: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    marginBottom: 4, opacity: 0.85,
  },
  replyPreviewText: { fontSize: 11, fontFamily: 'Inter_500Medium', color: c.textMuted, flexShrink: 1 },
  replyPreviewTextMine: { color: c.primarySofter },

  /**
   * A horizontal ScrollView has no height of its own.
   *
   * Its children are laid out along the main axis, and their size on the
   * CROSS axis does not propagate back up — so a horizontal ScrollView
   * given no height is not sized by the chips inside it, and the strip
   * rendered about half a chip tall with the rest clipped. This is why
   * every horizontal rail elsewhere in the app sits inside something with
   * a definite height.
   *
   * So the height is stated, not measured: the chip is exactly CHIP_H and
   * the strip is CHIP_H plus a little, which also means the two cannot
   * drift apart. flexShrink 0 so the list above cannot claim it back.
   */
  suggestScroll: {
    flexGrow: 0,
    flexShrink: 0,
    height: CHIP_H + 4,
    marginBottom: 10,
  },
  suggestRow: {
    paddingHorizontal: 16,
    gap: 8,
    alignItems: 'center',
  },
  suggestChip: {
    height: CHIP_H,
    justifyContent: 'center',
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.primaryMid,
    backgroundColor: c.primarySoft,
  },
  suggestChipText: { fontSize: 13, fontFamily: 'Inter_500Medium', color: c.primary },
  palsBar: {
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 24,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: c.border,
    backgroundColor: c.background,
  },
  palsText: {
    fontSize: 13,
    fontFamily: 'Inter_400Regular',
    color: c.textMuted,
    textAlign: 'center',
    lineHeight: 18,
  },
  palsBtn: {
    backgroundColor: c.primary,
    borderRadius: 999,
    paddingVertical: 10,
    paddingHorizontal: 28,
    minWidth: 150,
    alignItems: 'center',
  },
  palsBtnText: { fontSize: 14, fontFamily: 'Inter_600SemiBold', color: c.onColor },
  composerBar: {
    paddingHorizontal: 16, paddingTop: 10,
    borderTopWidth: 1, borderTopColor: c.border,
    backgroundColor: c.background,
  },
  composerBtn: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: c.surfaceSubtle, borderWidth: 1, borderColor: c.border,
    borderRadius: 20, paddingHorizontal: 14, paddingVertical: 10,
  },
  composerBtnText: { fontSize: 14, fontFamily: 'Inter_400Regular', color: c.textFaint },

  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, transform: [{ scaleY: -1 }] },
  emptyText: { fontSize: 14, fontFamily: 'Inter_400Regular', color: c.textFaint, textAlign: 'center' },
});
