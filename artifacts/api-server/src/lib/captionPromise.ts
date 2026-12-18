/**
 * captionPromise.ts
 *
 * Does a caption announce a LIST of films without naming any?
 *
 * "10/10 movies" over a reel that recites ten titles aloud is the shape
 * this exists for. The caption names nothing, so the caption pipeline
 * finds nothing and the post falls to the comments — which on a list
 * post are the worst source in the whole pipeline. Under "10/10 movies"
 * the audience names its own favourites, argues, and jokes; whatever
 * surfaces first is somebody else's list, not the one in the clip.
 *
 * The clip's own audio has the real answer, and it is already
 * downloading by this point. So when a caption promises films and
 * delivers none, the audio is tried BEFORE the comments rather than
 * after them.
 *
 * Deliberately cheap and deliberately generous. This only reorders two
 * steps that both still run, so a false positive costs the time of an
 * audio call that was going to happen anyway, and a false negative
 * leaves the old order. Neither is worth a Gemini call to decide.
 */

/** Plural, because "a 10/10 movie" is one film and "10/10 movies" is a list. */
const PLURAL_NOUNS =
  /\b(movies|films|flicks|series|shows|documentaries|thrillers|comedies|horrors|watchlist)\b/i;

/**
 * Words that announce a ranking or a set even without a plural noun —
 * "my top 5", "best of 2025", "a countdown".
 */
const LIST_WORDS =
  /\b(top\s*\d+|top\s*(three|four|five|six|seven|eight|nine|ten)|countdown|ranked|ranking|tier\s*list|best\s+of|my\s+favou?rites?|recommendations)\b/i;

/**
 * A number big enough to be a list, as digits or as a word.
 *
 * Two is the floor: "2 films" is a list, "1 film" is not. Ratings are
 * not excluded here — "10/10" offers a 10 that means a score, not a
 * count — because the number is only ever corroboration for a plural
 * noun, never the deciding signal on its own.
 */
const COUNTS =
  /\b([2-9]|[1-9]\d)\b|\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)\b/i;

export interface CaptionPromise {
  /** Try the clip's own audio before the audience's comments. */
  promisesList: boolean;
  /** Why, for the log — this decision is otherwise invisible. */
  reason: "plural-and-count" | "list-words" | "plural-noun" | "none";
}

export function readCaptionPromise(
  caption: string | null | undefined
): CaptionPromise {
  const text = (caption ?? "").trim();
  if (!text) return { promisesList: false, reason: "none" };

  const plural = PLURAL_NOUNS.test(text);

  // Strongest: "10/10 movies", "5 films you need to see".
  if (plural && COUNTS.test(text)) {
    return { promisesList: true, reason: "plural-and-count" };
  }
  // "my top 5", "a horror countdown" — a ranking is a list whether or
  // not it says the word "films".
  if (LIST_WORDS.test(text)) {
    return { promisesList: true, reason: "list-words" };
  }
  // Weakest, and still worth acting on: a caption that talks about
  // films in the plural and names none of them is pointing at the rest
  // of the post, which is the clip.
  if (plural) {
    return { promisesList: true, reason: "plural-noun" };
  }
  return { promisesList: false, reason: "none" };
}

/**
 * What to tell the audio step about the post it came from.
 *
 * Explicitly NOT for titles. The caption named none — that is how we
 * got here — so anything title-shaped in it has already failed to
 * resolve, and inviting the model to mine it again would only let a
 * hashtag or a username in by the back door. It is here to say what
 * KIND of thing this is: a list, with roughly this many entries, so
 * stopping after the first two or three would be wrong.
 */
export function buildAudioContext(
  caption: string | null | undefined
): string | undefined {
  const text = (caption ?? "").trim();
  if (!text) return undefined;
  const clipped = text.length > 600 ? `${text.slice(0, 600)}…` : text;
  return (
    "The post this audio came from is captioned:\n\n" +
    `"${clipped}"\n\n` +
    "Use that ONLY to understand what kind of post this is — in " +
    "particular whether it is a list and roughly how long. It named no " +
    "films itself, so do not take titles from it. If it announces a " +
    "number of films, expect the audio to name that many and keep " +
    "listening to the end rather than stopping after the first few."
  );
}

/**
 * How many films a caption has to have actually named before it counts
 * as having delivered the list it promised.
 *
 * A caption reading "10/10 movies" that yields one or two titles has
 * not given you the list — it has given you whatever happened to be
 * title-shaped in it, which on Instagram is as likely to be a hashtag
 * or a tagged account as a film. Below this, the clip itself gets a
 * turn before that answer is accepted.
 *
 * Three rather than two: a genuine "two films that broke me" post
 * exists, and is answered correctly by its own caption.
 */
export const LIST_DELIVERED_MIN = 3;
