/**
 * Your own profile, as the people looking at it see it.
 *
 * This tab used to be the settings page, which is not what a profile is:
 * somebody tapping Profile wants to see what they look like, what is in
 * their locker and who is following them — not a theme switcher and a
 * delete-account button. Settings moved to its own screen behind the
 * gear in the corner, which is where it belongs and where nobody has to
 * walk past it.
 *
 * The body is UserProfileView, the same component a visitor's tap
 * renders, pointed at your own id. That is deliberate: it is the only
 * way the "Preview as a visitor" toggle can be trusted, since the thing
 * it toggles is the thing everybody else is already looking at. Two
 * implementations would mean the preview quietly drifting from the truth
 * it claims to show.
 */
import React, { useState } from 'react';
import { View, TouchableOpacity, StyleSheet } from 'react-native';
import { Text } from '@/components/AppText';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '@clerk/expo';
import {
  useGetFollows,
  getGetFollowsQueryKey,
} from '@workspace/api-client-react';
import { UserProfileView } from '@/components/UserProfileView';
import { FollowRequestsSheet } from '@/components/FollowRequestsSheet';
import { SignedOutGate } from '@/components/SignedOutGate';
import { useColors } from '@/hooks/useColors';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import type { Palette } from '@/constants/colors';

export default function ProfileTab() {
  const { isLoaded, isSignedIn, userId: myClerkId } = useAuth();
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const [requestsOpen, setRequestsOpen] = useState(false);

  /**
   * Requests waiting on an answer, for the badge on the bell.
   *
   * Shares the query the tab bar's badge already polls, so the two
   * cannot disagree and the sheet opens on a warm cache.
   */
  const { data: followsData } = useGetFollows({
    query: { queryKey: getGetFollowsQueryKey(), enabled: Boolean(isSignedIn) },
  });
  const waitingCount = followsData?.incomingRequests?.length ?? 0;

  if (!isLoaded) return null;

  // A gate, never a redirect: a tab that bounces somebody to sign-in is
  // what guideline 5.1.1(v) rejected this app over three times.
  if (!isSignedIn || !myClerkId) {
    return (
      <SignedOutGate
        icon="person-outline"
        title="Your locker, your lists, your settings"
        blurb="Create an account to save films, rate them, follow people and keep your watchlist across devices."
      />
    );
  }

  return (
    <View style={styles.root}>
      <UserProfileView
        clerkId={myClerkId}
        underTabBar
        headerRight={
          <View style={styles.headerActions}>
            <TouchableOpacity
              onPress={() => setRequestsOpen(true)}
              style={styles.headerBtn}
              hitSlop={8}
              activeOpacity={0.7}
              accessibilityLabel={
                waitingCount > 0 ? `Follow requests, ${waitingCount} waiting` : 'Follow requests'
              }
            >
              <Ionicons
                name={waitingCount > 0 ? 'person-add' : 'person-add-outline'}
                size={21}
                color={waitingCount > 0 ? colors.primary : colors.text}
              />
              {waitingCount > 0 && (
                <View style={styles.badge}>
                  <Text style={styles.badgeText}>{waitingCount > 9 ? '9+' : waitingCount}</Text>
                </View>
              )}
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => router.push('/settings')}
              style={styles.headerBtn}
              hitSlop={8}
              activeOpacity={0.7}
              accessibilityLabel="Settings"
            >
              <Ionicons name="settings-outline" size={21} color={colors.text} />
            </TouchableOpacity>
          </View>
        }
      />

      <FollowRequestsSheet visible={requestsOpen} onClose={() => setRequestsOpen(false)} />
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.background },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  headerBtn: { padding: 4, alignItems: 'center', justifyContent: 'center' },
  badge: {
    position: 'absolute', top: 0, right: -2,
    minWidth: 16, height: 16, borderRadius: 8,
    backgroundColor: '#EF4444',
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: 3,
    borderWidth: 1.5, borderColor: c.background,
  },
  badgeText: { fontSize: 9, fontFamily: 'Inter_700Bold', color: '#FFFFFF' },
});
