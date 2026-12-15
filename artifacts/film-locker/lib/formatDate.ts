/**
 * How a date reads in a list.
 *
 * There were four copies of this, three of them identical and the fourth
 * differing only in saying "5d ago" where the others said "5d" — in the
 * conversation list, the thread, the feed and the film comments. All four
 * ended the same way, falling through to toLocaleDateString(), which
 * renders "08/12/2026": eight glyphs of which two are separators, and
 * ambiguous besides, since 08/12 is December in London and August in New
 * York.
 *
 * "8 Dec" is shorter, unambiguous, and reads as a date rather than as a
 * serial number.
 *
 * The month names are a fixed list rather than Intl, deliberately. A
 * locale-aware short month would render "Dec 8" on a device set to
 * en-US, so the format would depend on a setting nobody chose with this
 * screen in mind. One format everywhere is worth more here than
 * localisation the app does not otherwise have — the synopses are
 * English only.
 *
 * RN-free so it can be run under tsx and checked. See CLAUDE.md.
 */

const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

/**
 * "8 Dec", or "8 Dec 2025" once the year is no longer this one.
 *
 * The year is dropped for the current year because it is the answer
 * everybody already has, and kept otherwise because "17 Sep" on a
 * two-year-old thread is a lie by omission.
 */
export function shortDate(date: Date, now: Date = new Date()): string {
  const stamp = `${date.getDate()} ${MONTHS[date.getMonth()]}`;
  return date.getFullYear() === now.getFullYear() ? stamp : `${stamp} ${date.getFullYear()}`;
}

export interface RelativeOptions {
  /**
   * Append " ago" to the relative part: "5d ago" rather than "5d".
   *
   * The comment threads read as prose and want it; the tight columns of
   * the conversation list and the feed do not, and said so by having
   * their own copy of this function.
   */
  ago?: boolean;
  /** Overridable so a test is not at the mercy of the clock. */
  now?: Date;
}

/** Recent times as an age, anything older as a date. */
export function relativeDate(date: Date, opts: RelativeOptions = {}): string {
  const now = opts.now ?? new Date();
  const suffix = opts.ago ? ' ago' : '';

  const diff = now.getTime() - date.getTime();
  const mins = Math.floor(diff / 60000);
  // A clock that disagrees with the server by a few seconds should read
  // as "just now", not as a negative age.
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m${suffix}`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h${suffix}`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d${suffix}`;
  return shortDate(date, now);
}
