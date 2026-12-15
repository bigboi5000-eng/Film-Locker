import React, { useEffect } from 'react';
import { View } from 'react-native';
import { Tabs } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '@clerk/expo';
import { useUser } from '@clerk/expo';
import { useColors } from '@/hooks/useColors';
import {
  setAuthTokenGetter,
  setAuthStateDescriber,
  useGetConversations,
  getGetConversationsQueryKey,
  useGetFollows,
  getGetFollowsQueryKey,
  useSyncUser,
} from '@workspace/api-client-react';

// The badge red is the same in both themes: it has to shout, and a muted
// one would stop doing its job on a dark tab bar.
const BADGE_RED = '#EF4444';

/** Inbox icon with an optional unread count badge */
function InboxTabIcon({
  color,
  focused,
  unreadCount,
}: {
  color: string;
  focused: boolean;
  unreadCount: number;
}) {
  const colors = useColors();
  return (
    <View style={{ width: 26, height: 26, alignItems: 'center', justifyContent: 'center' }}>
      <Ionicons name={focused ? 'mail' : 'mail-outline'} size={22} color={color} />
      {unreadCount > 0 && (
        <View
          style={{
            position: 'absolute',
            top: -3,
            right: -6,
            minWidth: 16,
            height: 16,
            borderRadius: 8,
            backgroundColor: BADGE_RED,
            alignItems: 'center',
            justifyContent: 'center',
            paddingHorizontal: 3,
            borderWidth: 1.5,
            borderColor: colors.background,
          }}
        >
        </View>
      )}
    </View>
  );
}

export default function TabLayout() {
  const { isSignedIn, isLoaded, getToken } = useAuth();
  const { user } = useUser();
  const { mutateAsync: syncUser } = useSyncUser();
  const insets = useSafeAreaInsets();
  const colors = useColors();

  // Wire Clerk bearer token into the generated API client for every request
  useEffect(() => {
    setAuthTokenGetter(() => getToken());
    // And what the app believes about itself, sent only when a request
    // ends up with no token. From the server a tokenless request looks
    // like an ordinary signed-out visitor; this is what distinguishes
    // that from the app insisting it is signed in while Clerk hands back
    // nothing — which is the state we are actually chasing.
    setAuthStateDescriber(
      () => `isSignedIn=${isSignedIn} isLoaded=${isLoaded} hasUser=${Boolean(user)}`,
    );
  }, [getToken, isSignedIn, isLoaded, user]);

  // JIT-provision the user row in the DB on every sign-in
  useEffect(() => {
    if (!user) return;
    const email = user.primaryEmailAddress?.emailAddress;
    if (!email) return;
    syncUser({
      // avatarUrl is deliberately always null. Clerk's `imageUrl` is whatever
      // the social provider supplied, and for an account with no photo Google
      // returns a generated image of the first letter of the person's name —
      // so syncing it put a "J" on other people's screens for someone who had
      // chosen their own initials, and never uploaded a picture at all.
      //
      // Sent as an explicit null rather than omitted so that rows already
      // carrying a provider image are cleared the next time the app opens.
      // The column stays for a future in-app avatar upload; nothing writes it
      // for now, so every avatar falls through to the initials.
      data: { email, avatarUrl: null, username: user.username ?? null },
    }).catch(() => {
      // Non-fatal — best-effort
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  // What the Inbox badge counts.
  //
  // Unread recommendations plus follow requests waiting on an answer. The
  // badge used to be unread recommendations alone, so a request to connect
  // arrived with no indication anywhere on the tab bar — the only way to
  // discover one was to open the tab and switch to Film Pals, which nobody
  // does without a reason to.
  const { data: conversationData } = useGetConversations({
    query: {
      queryKey: getGetConversationsQueryKey(),
      enabled: Boolean(isSignedIn),
      refetchInterval: 30_000,
    },
  });
  const { data: followsData } = useGetFollows({
    query: {
      queryKey: getGetFollowsQueryKey(),
      enabled: Boolean(isSignedIn),
      refetchInterval: 60_000,
    },
  });
  const unreadCount =
    (conversationData?.unreadCount ?? 0) + (followsData?.incomingRequests?.length ?? 0);

  if (!isLoaded) return null;

  // No redirect for signed-out visitors, deliberately.
  //
  // This used to send anyone without an account straight to the sign-in
  // screen, which is what App Store guideline 5.1.1(v) rejected the app
  // over: an app may not require registration to reach features that are
  // not account based, and browsing films is not account based.
  //
  // The discovery endpoints never needed auth — trending, new releases,
  // search, film details, community scores and comments are all public — so
  // the wall was this line alone. The account-based tabs explain themselves
  // instead, and the actions that genuinely need an account ask at the point
  // of use.

  return (
    <Tabs
      /**
       * Back walks back through the tabs you have actually visited, and
       * stops at Home.
       *
       * The default is 'firstRoute', which jumps straight to Home from
       * wherever you are — so Home → Feed → Community answered one back
       * press by skipping Feed entirely, which is not where you were.
       * 'history' retraces the route, and because Home is the first tab
       * it is always the last stop before the app exits.
       *
       * Set explicitly rather than left to the default, since the default
       * is the navigator's choice and this is ours.
       */
      backBehavior="history"
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.primary,
        tabBarInactiveTintColor: colors.textFaint,
        tabBarStyle: {
          backgroundColor: colors.background,
          borderTopColor: colors.border,
          borderTopWidth: 1,
          // Extra bottom space for the home-indicator/gesture-nav safe
          // area, so the icons/labels sit above it instead of the
          // indicator overlapping the tab bar's own bottom padding.
          height: 60 + insets.bottom,
          paddingBottom: 8 + insets.bottom,
          paddingTop: 6,
        },
        tabBarLabelStyle: {
          fontSize: 11,
          fontFamily: 'Inter_500Medium',
        },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Home',
          tabBarIcon: ({ color, focused }) => (
            <Ionicons name={focused ? 'home' : 'home-outline'} size={22} color={color} />
          ),
        }}
      />
      {/*
        Holds both halves of the locker behind a toggle, so "Watchlist" is
        strictly narrower than what is in here — the watched films are in
        it too. Called that anyway: the watchlist is what people open it
        for and what they came to the app to keep, and "Films" was vague
        enough that it could have meant any of the four other tabs.

        Label and route agree again now, which they did not while it was
        called Films. The route cannot move regardless: the share handler
        and the film modal both navigate to it by path.
      */}
      <Tabs.Screen
        name="watchlist"
        options={{
          title: 'Watchlist',
          tabBarIcon: ({ color, focused }) => (
            <Ionicons name={focused ? 'albums' : 'albums-outline'} size={22} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="feed"
        options={{
          title: 'Feed',
          tabBarIcon: ({ color, focused }) => (
            <Ionicons name={focused ? 'newspaper' : 'newspaper-outline'} size={22} color={color} />
          ),
        }}
      />
      {/*
        Named Inbox, routed as "notifications".

        Inbox because that is what the badge means. The count is unread
        messages PLUS follow requests waiting on an answer, and a red 3 on
        "Inbox" explains itself where a red 3 on "Community" could have
        been anything — which is a fair part of why nobody found the
        follow requests in here. Both halves are honestly an inbox:
        somebody has done something that wants an answer.

        Not "Messages", which would drop the people half out of the name
        entirely and make that exact problem worse. Not "Friends", which
        is a third word for a relationship the app already calls Film
        Pals everywhere it matters.

        The route stays "notifications": push notifications already in
        flight carry "/(tabs)/notifications" as their destination and
        anything already installed deep-links to it. A label is not an
        address.
      */}
      <Tabs.Screen
        name="notifications"
        options={{
          title: 'Inbox',
          tabBarIcon: ({ color, focused }) => (
            <InboxTabIcon color={color} focused={focused} unreadCount={unreadCount} />
          ),
          tabBarBadge: unreadCount > 0 ? unreadCount : undefined,
        }}
      />
      {/*
        Your own locker and settings, last because that is where a profile
        tab lives everywhere else.

        It was a stack screen reached from the avatar on Home, which meant
        the one place holding your lists, your ratings and account deletion
        was behind a control a lot of people never pressed. The avatar
        still works and still shows your initials — it points here now.

        Signed out this shows SignedOutGate rather than redirecting, which
        it used to do. A tab that bounces you to sign-in is what 5.1.1(v)
        rejected the app over.
      */}
      <Tabs.Screen
        name="profile"
        options={{
          title: 'Profile',
          tabBarIcon: ({ color, focused }) => (
            <Ionicons name={focused ? 'person' : 'person-outline'} size={22} color={color} />
          ),
        }}
      />
    </Tabs>
  );
}
