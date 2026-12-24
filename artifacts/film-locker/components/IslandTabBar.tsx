/**
 * The bottom tab bar, as a floating blurred island.
 *
 * Drawn by hand rather than configured, for two reasons. The navigator
 * underneath is now a material-top-tabs one — which is what provides the
 * swipe between tabs — and its own bar is built for the top of a screen,
 * with an indicator rail and no icons. And a blurred bar has to be a real
 * view with a BlurView in it; there is no style for that.
 *
 * It renders over the screens, so nothing below reserves space for it.
 * Screens leave room with `tabBarSpace(insets.bottom)` from
 * constants/tabBar, which is where the height lives so that the two
 * cannot disagree.
 */
import React from 'react';
import { View, Pressable, StyleSheet, Platform } from 'react-native';
import { Text, MAX_FONT_SCALE_COMPACT } from '@/components/AppText';
import { BlurView } from 'expo-blur';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MaterialTopTabBarProps } from '@react-navigation/material-top-tabs';
import { useColors, useIsDark } from '@/hooks/useColors';
import {
  TAB_BAR_BOTTOM,
  TAB_BAR_HEIGHT,
  TAB_BAR_INSET,
  TAB_BAR_RADIUS,
} from '@/constants/tabBar';

/** The same red in both themes, so a count always reads as urgent. */
const BADGE_RED = '#EF4444';

type IconName = React.ComponentProps<typeof Ionicons>['name'];

/**
 * Route name → what to draw. Keyed on the ROUTE, not the label, because
 * the labels have been renamed twice (Films → Watchlist, Community →
 * Inbox) while the routes could not move: push notifications in flight
 * carry "/(tabs)/notifications" and the share handler navigates to
 * "/(tabs)/watchlist" by path.
 */
const TABS: Record<string, { label: string; on: IconName; off: IconName }> = {
  index: { label: 'Home', on: 'home', off: 'home-outline' },
  watchlist: { label: 'Watchlist', on: 'albums', off: 'albums-outline' },
  feed: { label: 'Feed', on: 'newspaper', off: 'newspaper-outline' },
  notifications: { label: 'Inbox', on: 'mail', off: 'mail-outline' },
  profile: { label: 'Profile', on: 'person', off: 'person-outline' },
};

/**
 * Routes that are drawn by another route's button.
 *
 * `watched` is the other half of the locker, and a page of this pager
 * so that one swipe can run straight through it — but it is not a sixth
 * place to be, so it gets no button of its own and lights Watchlist's
 * instead. Without this the bar shows nothing selected while you are on
 * it, which reads as the app having lost its place.
 */
const TAB_ALIASES: Record<string, string> = { watched: 'watchlist' };

export function IslandTabBar({
  state,
  navigation,
  badges,
}: MaterialTopTabBarProps & {
  /** Route name → count, for the ones that carry one. */
  badges?: Record<string, number>;
}) {
  const colors = useColors();
  const isDark = useIsDark();
  const insets = useSafeAreaInsets();

  return (
    <View
      style={[styles.wrap, { bottom: insets.bottom + TAB_BAR_BOTTOM }]}
      // The island floats over the screen, so without this the strip of
      // screen either side of it would stop taking touches.
      pointerEvents="box-none"
    >
      <View style={[styles.island, { shadowColor: isDark ? '#000' : '#0F172A' }]}>
        <BlurView
          intensity={isDark ? 55 : 70}
          tint={isDark ? 'dark' : 'light'}
          style={StyleSheet.absoluteFill}
        />
        {/*
          A wash over the blur, not instead of it.

          Blur alone is not enough to read against: a poster scrolling
          under a pale tint turns the labels to mush, and Android's blur
          is weaker than iOS' at the same intensity. The wash is heavier
          on Android for exactly that reason. It also means the bar still
          looks like a bar if the blur fails to render at all, which on an
          older device it can.
        */}
        <View
          style={[
            StyleSheet.absoluteFill,
            {
              backgroundColor: isDark
                ? Platform.OS === 'android' ? 'rgba(17,24,39,0.82)' : 'rgba(17,24,39,0.55)'
                : Platform.OS === 'android' ? 'rgba(255,255,255,0.86)' : 'rgba(255,255,255,0.6)',
            },
          ]}
        />
        <View style={[styles.hairline, { backgroundColor: colors.border }]} />

        <View style={styles.row}>
          {state.routes.map((route, i) => {
            const spec = TABS[route.name];
            // A route with no spec is one somebody added to the folder
            // without adding it here. Skipped rather than rendered blank.
            if (!spec) return null;

            // Focused when this button's route is current, OR when the
            // current route is one this button stands in for.
            const current = state.routes[state.index]?.name;
            const focused =
              current === route.name ||
              (current !== undefined && TAB_ALIASES[current] === route.name);
            const color = focused ? colors.primary : colors.textFaint;
            const count = badges?.[route.name] ?? 0;

            return (
              <Pressable
                key={route.key}
                onPress={() => {
                  // emit(), not navigate() — the navigator cancels the
                  // event when a listener on the screen handles it, which
                  // is what lets a tab scroll itself to the top when its
                  // own tab is pressed again.
                  const event = navigation.emit({
                    type: 'tabPress',
                    target: route.key,
                    canPreventDefault: true,
                  });
                  if (!focused && !event.defaultPrevented) {
                    navigation.navigate(route.name);
                  }
                }}
                onLongPress={() => {
                  navigation.emit({ type: 'tabLongPress', target: route.key });
                }}
                style={styles.tab}
                accessibilityRole="button"
                accessibilityState={focused ? { selected: true } : {}}
                accessibilityLabel={
                  count > 0 ? `${spec.label}, ${count} waiting` : spec.label
                }
              >
                <View style={styles.iconWrap}>
                  <Ionicons name={focused ? spec.on : spec.off} size={21} color={color} />
                  {count > 0 ? (
                    <View style={[styles.badge, { borderColor: colors.background }]}>
                      <Text
                        style={styles.badgeText}
                        numberOfLines={1}
                        maxFontSizeMultiplier={MAX_FONT_SCALE_COMPACT}
                      >
                        {count > 9 ? '9+' : count}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <Text
                  style={[styles.label, { color }]}
                  numberOfLines={1}
                  maxFontSizeMultiplier={MAX_FONT_SCALE_COMPACT}
                >
                  {spec.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: TAB_BAR_INSET, right: TAB_BAR_INSET },
  island: {
    height: TAB_BAR_HEIGHT,
    borderRadius: TAB_BAR_RADIUS,
    // Required: a BlurView drawn to the corners of an unclipped parent
    // ignores the radius and fills the rectangle.
    overflow: 'hidden',
    shadowOpacity: 0.18,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 12,
  },
  /* A hairline along the top edge, which is what stops the island
     dissolving into a light background when nothing is scrolled under it. */
  hairline: { position: 'absolute', left: 0, right: 0, top: 0, height: StyleSheet.hairlineWidth, opacity: 0.6 },
  row: { flex: 1, flexDirection: 'row', alignItems: 'center' },
  tab: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 2, height: '100%' },
  iconWrap: { width: 26, height: 23, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: 10, fontFamily: 'Inter_500Medium' },
  badge: {
    position: 'absolute',
    top: -3,
    right: -7,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: BADGE_RED,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 3,
    borderWidth: 1.5,
  },
  badgeText: { fontSize: 9, fontFamily: 'Inter_700Bold', color: '#FFFFFF' },
});
