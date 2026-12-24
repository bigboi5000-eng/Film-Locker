/**
 * ShareToFriendSheet
 *
 * Bottom-sheet style modal for recommending a film to one of the
 * people you follow. Shows a searchable list of followers; tapping
 * a person sends the recommendation.
 *
 * Usage:
 *   <ShareToFriendSheet
 *     visible={shareVisible}
 *     onClose={() => setShareVisible(false)}
 *     tmdbId={movie.tmdbId}
 *     filmTitle={movie.title}
 *     posterUrl={movie.posterUrl}
 *   />
 */

import React, { useState, useCallback, useMemo } from 'react';
import { View, StyleSheet, Modal, TouchableOpacity, FlatList, ActivityIndicator, Alert, KeyboardAvoidingView, Platform } from 'react-native';
import { Text, TextInput } from '@/components/AppText';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { webInputReset } from '@/lib/webInputReset';
import {
  useGetNotificationUsers,
  getGetNotificationUsersQueryKey,
  useSendNotification,
  type NotificationUser,
} from '@workspace/api-client-react';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import { useColors } from '@/hooks/useColors';
import type { Palette } from '@/constants/colors';

/**
 * One person in the list.
 *
 * Declared out here rather than inside the sheet, which is what made the
 * search feel dead. A component declared in a render body is a NEW function
 * on every render, and React compares element types by identity — so every
 * keystroke in the filter box did not re-render the rows, it unmounted and
 * rebuilt all of them, avatars and all. The list flickered, anything in
 * flight was thrown away, and nothing looked like it was responding to what
 * was being typed.
 */
function UserRow({
  user,
  sent,
  sending,
  onSend,
  onOpenChat,
}: {
  user: NotificationUser;
  sent: boolean;
  sending: boolean;
  onSend: (user: NotificationUser) => void;
  onOpenChat: (user: NotificationUser) => void;
}) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const initials = (user.displayInitials || user.username || '?').slice(0, 5).toUpperCase();

  return (
    <View style={styles.userRow}>
      {/* The person, not just a label: tapping them opens the conversation
          you already have with them, which is where you were going to end
          up anyway after recommending something. */}
      <TouchableOpacity
        style={styles.userTap}
        onPress={() => onOpenChat(user)}
        activeOpacity={0.6}
      >
        {user.avatarUrl ? (
          <Image source={{ uri: user.avatarUrl }} style={styles.avatar} contentFit="cover" />
        ) : (
          <View style={[styles.avatar, styles.avatarFallback]}>
            <Text style={styles.avatarInitials} numberOfLines={1} adjustsFontSizeToFit>{initials}</Text>
          </View>
        )}
        <Text style={styles.username} numberOfLines={1}>{user.username ?? 'Unknown'}</Text>
        <Ionicons name="chevron-forward" size={15} color={colors.textFaint} style={styles.userChevron} />
      </TouchableOpacity>
      {sending ? (
        <ActivityIndicator size="small" color={colors.primary} />
      ) : sent ? (
        <View style={styles.sentBadge}>
          <Ionicons name="checkmark" size={14} color={colors.successStrong} />
          <Text style={styles.sentText}>Sent!</Text>
        </View>
      ) : (
        <TouchableOpacity style={styles.sendBtn} onPress={() => onSend(user)} activeOpacity={0.8}>
          <Ionicons name="paper-plane-outline" size={14} color={colors.onColor} style={{ marginRight: 4 }} />
          <Text style={styles.sendBtnText}>Send</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

interface ShareToFriendSheetProps {
  visible: boolean;
  onClose: () => void;
  tmdbId: number;
  /** Film or series — carried so the recipient's tap opens the right one. */
  mediaType: 'movie' | 'tv';
  filmTitle: string;
  posterUrl: string;
  /**
   * Open the conversation with this person, for a caller that needs to do
   * more than route — the film sheet renders this one INSIDE itself, so
   * closing only this sheet would open the chat under a film still
   * covering the screen. Left out, the sheet routes there itself.
   */
  onOpenChat?: (user: NotificationUser) => void;
}

export function ShareToFriendSheet({
  visible,
  onClose,
  tmdbId,
  filmTitle,
  mediaType,
  posterUrl,
  onOpenChat,
}: ShareToFriendSheetProps) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [sentTo, setSentTo] = useState<Set<string>>(new Set());
  const [sendingTo, setSendingTo] = useState<string | null>(null);

  const { data, isLoading } = useGetNotificationUsers({ query: { queryKey: getGetNotificationUsersQueryKey(), enabled: visible } });
  const { mutateAsync: send } = useSendNotification();

  const users = data?.users ?? [];

  const filtered = useMemo(() => {
    if (!query.trim()) return users;
    const q = query.toLowerCase();
    return users.filter(
      (u) =>
        u.username?.toLowerCase().includes(q) ||
        u.clerkId.toLowerCase().includes(q)
    );
  }, [users, query]);

  const handleSend = useCallback(
    async (user: NotificationUser) => {
      if (Platform.OS !== 'web') Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      setSendingTo(user.clerkId);
      try {
        await send({
          data: { toUserId: user.clerkId, tmdbId, mediaType, filmTitle, posterUrl },
        });
        setSentTo((prev) => new Set([...prev, user.clerkId]));
      } catch (err: any) {
        Alert.alert('Error', err?.message ?? 'Could not send recommendation.');
      } finally {
        setSendingTo(null);
      }
    },
    [send, tmdbId, mediaType, filmTitle, posterUrl]
  );

  const handleClose = useCallback(() => {
    setQuery('');
    setSentTo(new Set());
    onClose();
  }, [onClose]);

  const handleOpenChat = useCallback(
    (user: NotificationUser) => {
      // Shut the sheet before routing, or the conversation opens behind a
      // modal that is still sitting on top of it.
      handleClose();
      // A caller that sits inside another modal has a second one to close
      // and does its own routing — see onOpenChat.
      if (onOpenChat) {
        onOpenChat(user);
        return;
      }
      router.push({
        pathname: '/inbox/[userId]',
        params: { userId: user.clerkId, username: user.username ?? '' },
      });
    },
    [handleClose, onOpenChat, router]
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={handleClose}
    >
      <KeyboardAvoidingView
        style={styles.overlay}
        // 'height' on Android, not undefined. Undefined means the view does
        // nothing at all, so the sheet stayed pinned to the bottom of the
        // screen with the keyboard drawn over the search box and the top of
        // the list. Every other sheet in the app already does this.
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <TouchableOpacity style={styles.backdrop} onPress={handleClose} activeOpacity={1} />
        <View style={styles.sheet}>
          {/* Handle */}
          <View style={styles.handle} />

          {/* Header */}
          <View style={styles.sheetHeader}>
            <View style={styles.sheetHeaderInfo}>
              <Image source={{ uri: posterUrl }} style={styles.filmPoster} contentFit="cover" />
              <View style={styles.sheetHeaderText}>
                <Text style={styles.sheetTitle}>Recommend film</Text>
                <Text style={styles.sheetFilm} numberOfLines={2}>{filmTitle}</Text>
              </View>
            </View>
            <TouchableOpacity onPress={handleClose} style={styles.closeBtn} activeOpacity={0.7}>
              <Ionicons name="close" size={22} color={colors.textMuted} />
            </TouchableOpacity>
          </View>

          {/* Search */}
          <View style={styles.searchRow}>
            <Ionicons name="search-outline" size={16} color={colors.textFaint} style={{ marginRight: 8 }} />
            <TextInput
              style={styles.searchInput}
              value={query}
              onChangeText={setQuery}
              placeholder="Filter people…"
              placeholderTextColor={colors.textFaint}
              autoCapitalize="none"
            />
          </View>

          {/* List */}
          {isLoading ? (
            <ActivityIndicator color={colors.primary} style={{ marginVertical: 32 }} />
          ) : filtered.length === 0 ? (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>
                {users.length === 0
                  ? 'Follow people to recommend films to them.'
                  : 'No results match your search.'}
              </Text>
            </View>
          ) : (
            <FlatList
              data={filtered}
              keyExtractor={(u) => u.clerkId}
              renderItem={({ item }) => (
                <UserRow
                  user={item}
                  sent={sentTo.has(item.clerkId)}
                  sending={sendingTo === item.clerkId}
                  onSend={handleSend}
                  onOpenChat={handleOpenChat}
                />
              )}
              style={styles.list}
              keyboardShouldPersistTaps="handled"
            />
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: {
    backgroundColor: c.background,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    maxHeight: '75%',
    paddingBottom: 32,
  },
  handle: {
    width: 40, height: 4, borderRadius: 2,
    backgroundColor: c.border, alignSelf: 'center', marginTop: 10, marginBottom: 8,
  },

  sheetHeader: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 16, paddingBottom: 14,
    borderBottomWidth: 1, borderBottomColor: c.surfaceAlt,
  },
  sheetHeaderInfo: { flexDirection: 'row', alignItems: 'center', flex: 1 },
  filmPoster: { width: 36, height: 54, borderRadius: 6, marginRight: 10 },
  sheetHeaderText: { flex: 1 },
  sheetTitle: { fontSize: 12, fontFamily: 'Inter_400Regular', color: c.textFaint, marginBottom: 2 },
  sheetFilm: { fontSize: 15, fontFamily: 'Inter_600SemiBold', color: c.text },
  closeBtn: { padding: 4, marginLeft: 8 },

  searchRow: {
    flexDirection: 'row', alignItems: 'center',
    marginHorizontal: 16, marginVertical: 12,
    backgroundColor: c.surfaceSubtle, borderRadius: 8,
    paddingHorizontal: 12, paddingVertical: 8,
    borderWidth: 1, borderColor: c.border,
  },
  searchInput: { flex: 1, fontSize: 14, fontFamily: 'Inter_400Regular', color: c.text, ...webInputReset },

  /**
   * flexShrink, NOT flex.
   *
   * The sheet above has maxHeight and no height, so it sizes to its
   * content. `flex: 1` inside a container whose height comes FROM its
   * children resolves to zero — the parent waits on the child, the child
   * waits on the parent, and the list renders 0px tall. The sheet still
   * opened with its handle, header and search box, so it looked like a
   * share sheet that had simply found no friends.
   *
   * flexShrink: 1 takes the content's height when it fits and gives way
   * when the sheet hits its cap, which is also what makes it scroll.
   */
  list: { flexShrink: 1 },

  userRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 16, paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: c.surfaceSubtle,
  },
  avatar: { width: 40, height: 40, borderRadius: 20, marginRight: 12 },
  avatarFallback: { backgroundColor: c.avatarBg, alignItems: 'center', justifyContent: 'center' },
  avatarInitials: { fontSize: 14, fontFamily: 'Inter_700Bold', color: c.avatarFg },
  userTap: { flex: 1, flexDirection: 'row', alignItems: 'center' },
  username: { flex: 1, fontSize: 15, fontFamily: 'Inter_500Medium', color: c.text },
  userChevron: { marginHorizontal: 6 },

  sendBtn: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: c.primary, paddingHorizontal: 14, paddingVertical: 7, borderRadius: 20,
  },
  sendBtnText: { fontSize: 13, fontFamily: 'Inter_600SemiBold', color: c.onColor },
  sentBadge: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: c.successSoft, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 20,
  },
  sentText: { fontSize: 13, fontFamily: 'Inter_600SemiBold', color: c.successStrong },

  empty: { padding: 32, alignItems: 'center' },
  emptyText: { fontSize: 14, fontFamily: 'Inter_400Regular', color: c.textFaint, textAlign: 'center', lineHeight: 20 },
});
