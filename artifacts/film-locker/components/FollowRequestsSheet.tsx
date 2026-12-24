/**
 * Who is waiting on you, and who you are waiting on.
 *
 * This is not a new feature — Community › Friends has shown incoming
 * requests, sent requests, Film Pals and followers for a while, with the
 * same accept and decline. The problem is that it is two taps behind a
 * tab named after something else, so people did not know a request had
 * arrived, and following each other is what the whole messaging side of
 * the app depends on. A request that nobody notices is a Film Pal who
 * never happens.
 *
 * So this is a shortcut, deliberately a small one. It shows the thing
 * that needs an answer and lets you answer it; everything else — Film
 * Pals, followers, unfollowing — stays in Community, with a link at the
 * bottom to get there. Two full management screens would be two places
 * to keep in step, and the second one would lose.
 *
 * It reads the same /follows query as that screen, so a request accepted
 * here is gone from both the moment the cache is invalidated.
 */
import React, { useCallback, useState } from 'react';
import { View, Modal, ScrollView, TouchableOpacity, ActivityIndicator, StyleSheet, Alert } from 'react-native';
import { Text } from '@/components/AppText';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQueryClient } from '@tanstack/react-query';
import {
  useGetFollows,
  useGetMe,
  getGetMeQueryKey,
  useAcceptFollowRequest,
  useDeclineFollowRequest,
  getGetFollowsQueryKey,
  getGetNotificationUsersQueryKey,
  type PublicUserProfile,
} from '@workspace/api-client-react';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import { useColors } from '@/hooks/useColors';
import type { Palette } from '@/constants/colors';

/** Initials, or a person icon. Clerk's avatar is deliberately never used. */
function Avatar({ user }: { user: PublicUserProfile }) {
  const styles = useThemedStyles(makeStyles);
  const colors = useColors();
  const initials = (user.displayInitials || user.username || '').slice(0, 2).toUpperCase();
  return (
    <View style={styles.avatar}>
      {initials ? (
        <Text style={styles.avatarText}>{initials}</Text>
      ) : (
        <Ionicons name="person" size={16} color={colors.primary} />
      )}
    </View>
  );
}

export function FollowRequestsSheet({
  visible,
  onClose,
}: {
  visible: boolean;
  onClose: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const queryClient = useQueryClient();

  // Fetched only once opened, and in practice instant: the tab layout
  // already polls this same query for the badge, so the cache is warm and
  // this shares it rather than firing a second request on mount.
  const { data, isLoading } = useGetFollows({
    query: { queryKey: getGetFollowsQueryKey(), enabled: visible },
  });
  const { data: me } = useGetMe({ query: { queryKey: getGetMeQueryKey(), enabled: visible } });
  const { mutateAsync: accept } = useAcceptFollowRequest();
  const { mutateAsync: decline } = useDeclineFollowRequest();
  const [busyId, setBusyId] = useState<string | null>(null);

  const incoming = data?.incomingRequests ?? [];
  const outgoing = data?.outgoingRequests ?? [];

  const invalidate = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: getGetFollowsQueryKey() }),
      queryClient.invalidateQueries({ queryKey: getGetNotificationUsersQueryKey() }),
    ]);
  }, [queryClient]);

  const answer = useCallback(
    async (user: PublicUserProfile, how: 'accept' | 'decline') => {
      setBusyId(user.clerkId);
      try {
        if (how === 'accept') await accept({ userId: user.clerkId });
        else await decline({ userId: user.clerkId });
        await invalidate();
      } catch {
        Alert.alert(
          'Could not do that',
          how === 'accept'
            ? 'That request could not be accepted. It may have been withdrawn.'
            : 'That request could not be declined. It may have been withdrawn.',
        );
      } finally {
        setBusyId(null);
      }
    },
    [accept, decline, invalidate],
  );

  const openAllPeople = useCallback(() => {
    onClose();
    router.push('/(tabs)/notifications?tab=friends');
  }, [onClose, router]);

  return (
    <Modal transparent visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <TouchableOpacity style={StyleSheet.absoluteFill} onPress={onClose} activeOpacity={1} />
        <View style={[styles.sheet, { paddingBottom: insets.bottom + 16 }]}>
          <View style={styles.handle} />
          <View style={styles.head}>
            <Text style={styles.title}>Follow requests</Text>
            <TouchableOpacity onPress={onClose} hitSlop={10}>
              <Ionicons name="close" size={22} color={colors.textMuted} />
            </TouchableOpacity>
          </View>

          {/* flexShrink, never flex: 1. The sheet has maxHeight and no
              height, so a flex child waits on a parent that is waiting on
              it and renders 0px tall. This has bitten this codebase twice. */}
          <ScrollView style={styles.body} contentContainerStyle={{ paddingBottom: 8 }}>
            {isLoading ? (
              <ActivityIndicator color={colors.primary} style={{ marginVertical: 24 }} />
            ) : incoming.length === 0 && outgoing.length === 0 ? (
              <View style={styles.empty}>
                <Ionicons name="person-add-outline" size={32} color={colors.iconFaint} />
                {/* Why there are none, not just that there are none. A
                    follow only becomes a request when the account being
                    followed is private, so on a public account this is
                    empty permanently rather than merely today. */}
                <Text style={styles.emptyText}>
                  {me?.isPrivate
                    ? 'Nothing waiting. Requests to follow you appear here.'
                    : 'Nothing waiting. Your account is public, so people follow you without asking — make it private in Settings to approve each one.'}
                </Text>
              </View>
            ) : (
              <>
                {incoming.length > 0 && (
                  <>
                    <Text style={styles.sectionLabel}>WAITING ON YOU ({incoming.length})</Text>
                    {incoming.map((u) => (
                      <View key={u.clerkId} style={styles.row}>
                        <Avatar user={u} />
                        <Text style={styles.name} numberOfLines={1}>
                          {u.username ?? 'Unnamed user'}
                        </Text>
                        {busyId === u.clerkId ? (
                          <ActivityIndicator size="small" color={colors.primary} />
                        ) : (
                          <View style={styles.actions}>
                            <TouchableOpacity
                              style={styles.declineBtn}
                              onPress={() => answer(u, 'decline')}
                              activeOpacity={0.8}
                            >
                              <Text style={styles.declineText}>Decline</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.acceptBtn}
                              onPress={() => answer(u, 'accept')}
                              activeOpacity={0.85}
                            >
                              <Text style={styles.acceptText}>Accept</Text>
                            </TouchableOpacity>
                          </View>
                        )}
                      </View>
                    ))}
                  </>
                )}

                {outgoing.length > 0 && (
                  <>
                    <Text style={styles.sectionLabel}>WAITING ON THEM ({outgoing.length})</Text>
                    {outgoing.map((u) => (
                      <View key={u.clerkId} style={styles.row}>
                        <Avatar user={u} />
                        <Text style={styles.name} numberOfLines={1}>
                          {u.username ?? 'Unnamed user'}
                        </Text>
                        {/* No action. Withdrawing a request is unfollowing,
                            which lives with the rest of it in Community. */}
                        <Text style={styles.pending}>Requested</Text>
                      </View>
                    ))}
                  </>
                )}
              </>
            )}
          </ScrollView>

          <TouchableOpacity style={styles.allBtn} onPress={openAllPeople} activeOpacity={0.8}>
            <Ionicons name="people-outline" size={16} color={colors.primary} />
            <Text style={styles.allBtnText}>Film Pals and followers</Text>
            <Ionicons name="chevron-forward" size={15} color={colors.primary} />
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: c.background,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    maxHeight: '75%',
  },
  handle: {
    width: 40, height: 4, borderRadius: 2, backgroundColor: c.border,
    alignSelf: 'center', marginTop: 10, marginBottom: 6,
  },
  head: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 20, paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border,
  },
  title: { fontSize: 17, fontFamily: 'Inter_700Bold', color: c.text },
  body: { flexShrink: 1 },
  sectionLabel: {
    fontSize: 11, fontFamily: 'Inter_600SemiBold', letterSpacing: 0.8,
    color: c.textFaint, paddingHorizontal: 20, paddingTop: 16, paddingBottom: 8,
  },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    paddingHorizontal: 20, paddingVertical: 10,
  },
  avatar: {
    width: 36, height: 36, borderRadius: 18, backgroundColor: c.primarySoft,
    alignItems: 'center', justifyContent: 'center',
  },
  avatarText: { fontSize: 13, fontFamily: 'Inter_700Bold', color: c.primary },
  name: { flex: 1, fontSize: 14, fontFamily: 'Inter_500Medium', color: c.text },
  actions: { flexDirection: 'row', gap: 8 },
  acceptBtn: {
    backgroundColor: c.primary, borderRadius: 999,
    paddingVertical: 7, paddingHorizontal: 16,
  },
  acceptText: { fontSize: 13, fontFamily: 'Inter_600SemiBold', color: c.onColor },
  declineBtn: {
    borderRadius: 999, paddingVertical: 7, paddingHorizontal: 14,
    borderWidth: StyleSheet.hairlineWidth, borderColor: c.border,
  },
  declineText: { fontSize: 13, fontFamily: 'Inter_500Medium', color: c.textMuted },
  pending: { fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textFaint },
  empty: { alignItems: 'center', gap: 10, paddingVertical: 36 },
  emptyText: { fontSize: 14, fontFamily: 'Inter_400Regular', color: c.textMuted },
  allBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    marginHorizontal: 20, marginTop: 12,
    paddingVertical: 13, borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth, borderColor: c.border,
  },
  allBtnText: { fontSize: 14, fontFamily: 'Inter_600SemiBold', color: c.primary },
});
