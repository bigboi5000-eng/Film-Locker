/**
 * What to offer next, given what was just said.
 *
 * The composer groups its phrases by what they are for — openers, answers,
 * quotes — which is a good answer to "where do I find the thing I want to
 * say" and no answer at all to "what do I say to THIS". Replying "Something
 * scary" to "What are you feeling like?" means knowing the genre answers
 * live in the second row, behind a horizontal scroll.
 *
 * So a short strip sits above the composer with the two or three phrases
 * that actually follow from the last message. It is ADDITIVE: the rows are
 * untouched and always one tap away, which is what makes a wrong guess
 * here cost nothing. A guess is all it can ever be.
 *
 * Deliberately NOT a conversation tree. A tree is a state machine per
 * conversation, it has to be authored and maintained, it goes stale, and
 * it decides for people what they are allowed to mean next. Everything
 * worth having comes from the single last message, which the screen
 * already has in hand.
 *
 * And deliberately silent when there is no obvious answer. A quote, an
 * emoji or a named genre has no scripted follow-up, so the strip shows
 * nothing rather than padding itself with something plausible — a
 * suggestion that is always there is one nobody reads.
 *
 * Every phrase returned must exist in ConversationMessageContent, which is
 * enforced server-side: a phrase missing from that enum is rejected on
 * send however good it looks here. Nothing in this file invents one, which
 * is why it needs no spec change and no deploy before an app build.
 *
 * RN-free on purpose, so it can be run under tsx and checked. See the
 * testing note in CLAUDE.md.
 */
import type {
  ConversationFeedItem,
  ConversationMessageContent,
} from '@workspace/api-client-react';

type Phrase = ConversationMessageContent;

/** How many to show. Four is the most that fits without scrolling. */
const MAX = 4;

/** What the thread opens with when there is nothing to reply to. */
const OPENERS: Phrase[] = [
  'What are you feeling like?',
  'Any recommendations?',
  'Seen anything good lately?',
];

/**
 * Replies keyed on exactly what they said.
 *
 * Only entries where the follow-up is obvious. Anything whose answer
 * depends on taste, or that wants a film rather than a phrase, is left
 * out and falls through to nothing.
 */
const REPLIES: Partial<Record<string, Phrase[]>> = {
  // Open questions, answered from the genre set.
  'What are you feeling like?': ['Something funny', 'Something scary', 'Something easy', 'Anything but horror'],

  // "Got anything for me?" — the real answer is a film, which is not a
  // phrase, so the useful offer is to turn the question around.
  'Any recommendations?': ['What are you feeling like?', 'Yes', 'No'],
  'What should I watch tonight?': ['What are you feeling like?', 'Yes', 'No'],
  'Seen anything good lately?': ['Yes', 'No', 'What are you feeling like?'],

  // Closed questions.
  'Have you watched it yet?': ['Yes', 'No', 'Watched it!'],
  'Is it worth watching?': ['Yes', 'No', 'Loved it!'],
  'What did you think?': ['Loved it!', 'This was great!', 'Not for me this one'],

  // Verdicts.
  'Watched it!': ['What did you think?', '❤️'],
  'Loved it!': ['❤️', '😍', 'Thank you!'],
  'This was great!': ['❤️', '😍', 'Thank you!'],
  'Not for me this one': ['😭', 'Why so serious?'],
  'Thank you!': ['❤️', '👍'],

  // Yes/No on their own usually answer something of ours, so the natural
  // next move is to ask what they made of it.
  Yes: ['What did you think?', 'Is it worth watching?'],
  No: ['Is it worth watching?', 'Have you watched it yet?'],
};

export interface SuggestionContext {
  /** The newest item in the thread, or null when it is empty. */
  latest: ConversationFeedItem | null;
  /** The viewer's Clerk id, to tell "they said" from "I said". */
  meId: string | undefined;
  /**
   * Whether the viewer has already watched the film the item is about.
   *
   * Only watched/not-watched, with no third state for "saved but not yet
   * seen". There was one, and it produced exactly the same three phrases
   * as not having the film at all -- because the vocabulary has no "it's
   * on my list" to offer. A parameter that cannot change the answer reads
   * like it can, so it is gone.
   */
  watched: boolean;
}

/** Up to MAX phrases, in order, no repeats. */
export function suggestionsFor(ctx: SuggestionContext): Phrase[] {
  const { latest, meId, watched } = ctx;

  // An empty thread: offer the ways in.
  if (!latest) return OPENERS.slice(0, MAX);

  const mine = Boolean(meId) && latest.fromUserId === meId;

  if (latest.type === 'recommendation') {
    // Theirs, waiting on an answer from us. What we already know about
    // the film is the whole point: "Watched it!" is the right first
    // offer to somebody recommended something they have seen, and a
    // silly one to somebody who has not.
    if (!mine) {
      if (watched) return ['Watched it!', 'Loved it!', 'Not for me this one', 'Thank you!'];
      return ['Thank you!', 'Is it worth watching?', '❤️'];
    }
    // Ours, and they have not answered: the nudge.
    return ['Have you watched it yet?', 'What did you think?'];
  }

  if (latest.type === 'playlist') {
    return mine ? ['What did you think?'] : ['Thank you!', '❤️'];
  }

  // A message of our own has nothing to reply to. Offering openers here
  // would mean the strip never goes away, which is how it stops being
  // read.
  if (mine) return [];

  const replies = latest.content ? REPLIES[latest.content] : undefined;
  if (!replies) return [];

  const seen = new Set<string>();
  const out: Phrase[] = [];
  for (const r of replies) {
    if (seen.has(r)) continue;
    seen.add(r);
    out.push(r);
    if (out.length === MAX) break;
  }
  return out;
}
