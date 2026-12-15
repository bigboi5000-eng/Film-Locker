/**
 * How to name a set of identified titles, now that a set can hold both.
 *
 * The sheet said "25 Films Found" whatever was in it, which was true for
 * the whole of this app's life until series were let in and is now simply
 * wrong about a third of the time. The locker holds both, so the count
 * that introduces them has to as well.
 *
 * Follows `countNoun` in FilterBar rather than inventing a vocabulary:
 * films are "films", television is "series" — already both singular and
 * plural, which is why it never takes an "s" — and a kind that is not
 * known is a "title". That word is also the honest one for a mixed set
 * when a short form is needed.
 *
 * RN-free on purpose: FilterBar imports react-native, so nothing that
 * imports countNoun can be run under tsx, and this is the part worth
 * running.
 */

/** Only what this module needs of a match: TMDB's answer for the kind. */
export interface KindedMatch {
  media_type?: string | null;
}

export interface MatchCounts {
  films: number;
  series: number;
  total: number;
}

/**
 * Absent means film — the rule the server, the client and the database all
 * already follow, for rows written before the column existed and for app
 * builds that do not send one.
 */
export function countKinds(matches: readonly KindedMatch[]): MatchCounts {
  let series = 0;
  for (const m of matches) if (m.media_type === 'tv') series++;
  return { films: matches.length - series, series, total: matches.length };
}

/**
 * "20 films and 5 series", "25 films", "5 series", "1 film".
 *
 * Compound only when it has to be: the overwhelmingly common case is all
 * films, and "20 films and 0 series" would be a worse sentence than the
 * one being replaced. A pure-series set says "TV series" in full, since
 * "5 series" with no films beside it to set the context could be read as
 * anything.
 */
export function describeMatches(counts: MatchCounts): string {
  const { films, series } = counts;
  const f = `${films} film${films === 1 ? '' : 's'}`;
  if (series === 0) return f;
  if (films === 0) return `${series} TV series`;
  return `${f} and ${series} series`;
}

/**
 * The same thing in title case, for the sheet's heading.
 *
 * Separate rather than a flag because the heading capitalises the nouns
 * and the subtitle does not, and threading a boolean through to decide
 * that reads worse at both call sites than two names do.
 */
export function describeMatchesTitleCase(counts: MatchCounts): string {
  const { films, series } = counts;
  const f = `${films} Film${films === 1 ? '' : 's'}`;
  if (series === 0) return f;
  if (films === 0) return `${series} TV Series`;
  return `${f} and ${series} Series`;
}
