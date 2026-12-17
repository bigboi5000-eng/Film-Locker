/**
 * The floating tab bar's geometry, in one place.
 *
 * It had to leave this file's old home — a `tabBarStyle` on the navigator —
 * because the bar no longer sits in the layout. An absolutely positioned
 * bar takes no space, so every screen underneath has to leave room for it
 * by hand, and a number copied into six screens is a number that will
 * disagree with itself the first time the bar changes height.
 *
 * RN-free so it can be imported anywhere, including by anything testable.
 */

/** The island itself, not counting the gap under it. */
export const TAB_BAR_HEIGHT = 62;

/** Gap between the island and the screen edges, left, right and below. */
export const TAB_BAR_INSET = 14;

/** Rounded enough to read as a pill rather than a card. */
export const TAB_BAR_RADIUS = 26;

/**
 * How much bottom padding a scrolling screen needs so its last row clears
 * the island instead of sitting behind it.
 *
 * Takes the safe-area bottom because the island is positioned above the
 * home indicator, not over it. The extra 10 is breathing room: content
 * ending exactly at the island's edge looks clipped even when it is not.
 *
 *     contentContainerStyle={{ paddingBottom: tabBarSpace(insets.bottom) }}
 */
export function tabBarSpace(bottomInset: number): number {
  return bottomInset + TAB_BAR_INSET + TAB_BAR_HEIGHT + 10;
}
