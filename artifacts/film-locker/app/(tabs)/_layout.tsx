import React, { useEffect } from 'react';
import { withLayoutContext } from 'expo-router';
import { createMaterialTopTabNavigator } from '@react-navigation/material-top-tabs';
import { useAuth, useUser } from '@clerk/expo';
import { IslandTabBar } from '@/components/IslandTabBar';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import {
  setAuthTokenGetter,
  setAuthStateDescriber,
  useGetConversations,
  getGetConversationsQueryKey,
  useGetFollows,
  getGetFollowsQueryKey,
  useSyncUser,
} from '@workspace/api-client-react';

/**
 * The tabs, as a material-top-tab navigator positioned at the bottom.
 *
 * Not expo-router's `Tabs`, which wraps react-navigation's bottom-tabs —
 * and bottom-tabs cannot swipe. Swiping between tabs was the requirement;
 * material-top-tabs is built on a pager and gets it natively, and
 * `tabBarPosition="bottom"` plus a custom `tabBar` puts it where a bottom
 * bar belongs.
 *
 * What this costs, and it is worth being plain about it: the screens with
 * horizontal poster rails — Home, Watchlist, Profile — now have a
 * horizontal gesture of their own competing with the pager's. A swipe
 * that starts on a rail scrolls the rail, and one that starts anywhere
 * else changes tab, which is the behaviour the nested scrolling gives on
 * Android. A rail already at its end can feel sticky before the tab
 * change takes over.
 *
 * withLayoutContext is what keeps this a FILE-BASED layout: the routes
 * are still the files in this folder, so every existing path keeps
 * working — which matters because push notifications already in flight
 * carry "/(tabs)/notifications" and the share handler navigates to
 * "/(tabs)/watchlist".
 */
/**
 * What stands in when the tab bar itself throws: nothing, deliberately.
 *
 * Not the app's full crash screen, which would cover the tabs it is
 * drawn over. The tabs still swipe, so a bar-less app is navigable,
 * and the absence is the diagnosis.
 */
const TabBarFallback = () => null;

const { Navigator } = createMaterialTopTabNavigator();

// Inferred rather than parameterised. The explicit generics wanted
// ParamListBase and TabNavigationState from @react-navigation/native,
// which this package does not depend on directly — it reaches it only
// through expo-router, and under pnpm's strict layout a transitive
// dependency is not on the import path. That resolves here and fails in
// a bundler, which is the worst way to find out.
const SwipeTabs = withLayoutContext(Navigator);

export default function TabLayout() {
  const { isSignedIn, isLoaded, getToken } = useAuth();
  const { user } = useUser();
  const { mutateAsync: syncUser } = useSyncUser();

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
    <SwipeTabs
      tabBarPosition="bottom"
      /**
       * Back walks back through the tabs you have actually visited, and
       * stops at Home.
       *
       * The default is 'firstRoute', which jumps straight to Home from
       * wherever you are — so Home → Feed → Inbox answered one back press
       * by skipping Feed entirely, which is not where you were. 'history'
       * retraces the route, and because Home is the first tab it is
       * always the last stop before the app exits.
       */
      backBehavior="history"
      /**
       * The bar, inside a boundary of its own.
       *
       * This is both insurance and a probe. The previous attempt at this
       * showed the app's crash screen at launch with no way to tell
       * whether the NAVIGATOR or the BAR had thrown, because one error
       * took the whole tree down and release builds showed no reason.
       *
       * Now a throw in the bar costs the bar and nothing else: the tabs
       * still work, and they are still swipeable, so the app is usable
       * and the fault has named itself — no bar means the bar. A crash
       * screen instead means the navigator, and it now carries the
       * message.
       *
       * ErrorBoundary already console.errors whatever it catches, so
       * this is not a silent swallow; it is a visible one.
       */
      tabBar={(props) => (
        <ErrorBoundary FallbackComponent={TabBarFallback}>
          <IslandTabBar {...props} badges={{ notifications: unreadCount }} />
        </ErrorBoundary>
      )}
      screenOptions={{
        /**
         * The pager animates, the swipe works, and the bar above is
         * drawn by hand — so everything material-top-tabs would style
         * for a top bar is off. `swipeEnabled` is the whole point of
         * being on this navigator and is left at its default of true.
         */
        /**
         * A tab is not built until it is first reached.
         *
         * The pager would otherwise mount all five on launch, and three
         * of them fetch on mount — so a cold start would fire the feed,
         * the inbox and the profile before anybody had asked for them.
         * Once mounted a tab stays mounted, which is what keeps its
         * scroll position across a swipe past it.
         */
        lazy: true,
        /** Nothing, rather than a spinner for the frame before it mounts. */
        lazyPlaceholder: () => null,
        /**
         * A tap on a tab lands on it, rather than sliding there.
         *
         * This flag only governs the PROGRAMMATIC move: tab-view calls
         * setPage when it is on and setPageWithoutAnimation when it is
         * off, and the swipe gesture is a separate flag (swipeEnabled)
         * driving the pager's own scrolling. So dragging still follows
         * your finger; pressing Profile from Home no longer flicks
         * through Watchlist, Feed and Inbox on the way, which at five
         * tabs is a long way to travel for a button press.
         */
        animationEnabled: false,
      }}
    >
      <SwipeTabs.Screen name="index" options={{ title: 'Home' }} />
      {/*
        Holds both halves of the locker behind a toggle, so "Watchlist" is
        strictly narrower than what is in here — the watched films are in
        it too. Called that anyway: the watchlist is what people open it
        for, and "Films" was vague enough to mean any of the other four.

        The route cannot move regardless: the share handler and the film
        modal both navigate to it by path.
      */}
      <SwipeTabs.Screen name="watchlist" options={{ title: 'Watchlist' }} />
      {/*
        The other half of the locker, as a page rather than a tab.
        
        It has no button on the bar — five is already a lot, and Watched
        is half of the locker rather than a sixth place to be. The bar
        shows Watchlist as selected while you are here, and the folder
        tabs at the top of the screen are how you move between the two
        by tapping.
        
        A page of THIS pager, deliberately, after two attempts at a
        pager inside the Watchlist screen. Two pagers of the same
        orientation cannot share a horizontal gesture: the inner one
        took every drag and there was no swiping out of the tab, and no
        boolean can say "left goes between my lists, right goes to the
        next tab". In one row there is nothing to hand over — a swipe
        runs Home → Watchlist → Watched → Feed and keeps going.
      */}
      <SwipeTabs.Screen name="watched" options={{ title: 'Watched' }} />
      <SwipeTabs.Screen name="feed" options={{ title: 'Feed' }} />
      {/*
        Named Inbox, routed as "notifications".

        Inbox because that is what the badge means — unread messages PLUS
        follow requests waiting on an answer — and a red 3 on "Inbox"
        explains itself where a red 3 on "Community" could have been
        anything. The route stays "notifications" because push
        notifications already in flight carry it as their destination. A
        label is not an address.
      */}
      <SwipeTabs.Screen name="notifications" options={{ title: 'Inbox' }} />
      {/*
        Your own locker and settings, last because that is where a profile
        tab lives everywhere else. Signed out it shows SignedOutGate
        rather than redirecting — a tab that bounces you to sign-in is
        what 5.1.1(v) rejected the app over.
      */}
      <SwipeTabs.Screen name="profile" options={{ title: 'Profile' }} />
    </SwipeTabs>
  );
}
