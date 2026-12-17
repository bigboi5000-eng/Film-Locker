/**
 * The watched half of the locker.
 *
 * A route of its own rather than a state of the watchlist screen, so
 * that the two halves are two pages of the TAB pager — which is what
 * lets one horizontal swipe run Home → Watchlist → Watched → Feed
 * without stopping.
 *
 * It gets no button on the tab bar: five is already a lot, and Watched
 * is a half of the locker rather than a sixth place. The bar highlights
 * Watchlist while you are here (see TAB_ALIASES in IslandTabBar), and
 * the folder tabs at the top of the screen are how you move between the
 * two halves by tapping.
 *
 * The screen itself lives in watchlist.tsx; both routes render it.
 */
import React from 'react';
import { LockerScreen } from './watchlist';

export default function WatchedRoute() {
  return <LockerScreen mode="watched" />;
}
