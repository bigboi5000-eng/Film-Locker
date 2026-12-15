import { GoogleGenAI, Type } from "@google/genai";
import { GEMINI_TEXT_MODEL } from "./geminiModel";
import { withGeminiRetry } from "./geminiRetry";

export interface GeminiMovieMatch {
  movie_title: string;
  release_year: string;
  confidence_score: number;
  /**
   * "movie" or "tv".
   *
   * Asked for rather than inferred. The two are told apart by knowing what
   * the title IS, which is exactly what the model is already doing and
   * what nothing downstream can recover: a search for "Fargo" resolves to
   * both a film and a series, and picking by popularity gets it wrong
   * about half the time.
   *
   * Optional because a source that cannot tell says nothing, and a title
   * with no kind is looked up as a film first — which is what this
   * pipeline did for its whole life before series were allowed in.
   */
  media_type?: "movie" | "tv";
  /**
   * A reason to doubt this match, in the post's own words, or absent.
   *
   * Set only from evidence in the surrounding TEXT — a caption, or the
   * comments underneath — never from the model's own opinion of the
   * picture. The case it exists for: an AI-generated trailer captioned
   * "this would be the best trailer ever", recognised from its imagery as
   * Godzilla and offered with full confidence, where the comments
   * underneath said plainly that it was AI-generated and no such film
   * exists. The title resolved at TMDB, so nothing downstream could catch
   * it — the only correction available was the one already fetched and
   * thrown away.
   *
   * A short phrase for a person to read, e.g. "Comments say this is an
   * AI-generated trailer, not a real film".
   */
  caveat?: string;
  /** One-sentence hook — only populated by geminiRecommender.ts, absent elsewhere. */
  synopsis?: string;
  /**
   * How the film was identified, where the source could tell.
   *
   * "text" means a title was written down somewhere — printed on a poster,
   * burned into a still, typed in a caption. "imagery" means nothing named
   * it and the model recognised the film from what it could see.
   *
   * The two are not equally reliable and the confidence score does not
   * separate them: a scene recognised wrongly comes back as a real film
   * with a high score, because the model IS confident, and the TMDB lookup
   * cannot catch it either — the title resolves, it is simply the wrong
   * film. Only the image path fills this in; everything else leaves it
   * undefined, which means "not known" rather than "read from text".
   */
  identified_from?: "text" | "imagery";
}

export interface GeminiExtractionResult {
  movies: GeminiMovieMatch[];
  /**
   * Suggested playlist name when the source text is a curated/ranked list
   * (e.g. "Top 10 Horror Films of All Time"), null for a single-film mention.
   */
  list_title: string | null;
}

interface GeminiResponse {
  movies: GeminiMovieMatch[];
  list_title?: string | null;
}

let _client: GoogleGenAI | null = null;

function getClient(): GoogleGenAI {
  const apiKey = process.env["GEMINI_API_KEY"];
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set");
  if (!_client) _client = new GoogleGenAI({ apiKey });
  return _client;
}

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    movies: {
      type: Type.ARRAY,
      description: "All movies or films referenced in the text",
      items: {
        type: Type.OBJECT,
        properties: {
          movie_title: {
            type: Type.STRING,
            description: "The exact canonical title of the movie",
          },
          release_year: {
            type: Type.STRING,
            description:
              "Four-digit release year, e.g. '2010'. Empty string if unknown.",
          },
          confidence_score: {
            type: Type.NUMBER,
            description:
              "Confidence 0.0–1.0 that this token is truly a film or series " +
              "reference. 1.0 = unmistakably a title. 0.0 = almost certainly not.",
          },
          media_type: {
            type: Type.STRING,
            enum: ["movie", "tv"],
            description:
              "'tv' for a television series, miniseries or limited series; " +
              "'movie' for a feature film, including a television film. " +
              "Several titles exist as both — say which one the text means.",
          },
          caveat: {
            type: Type.STRING,
            description:
              "A short, plain reason to doubt that this title is what the " +
              "post actually shows — ONLY when the surrounding text or the " +
              "comments say so outright. Use it for an AI-generated, " +
              "fan-made, concept or parody trailer, or where people are " +
              "saying the film does not exist. Quote the reason the way a " +
              "person would say it, e.g. 'Comments say this is an " +
              "AI-generated trailer, not a real film'. Leave it out " +
              "entirely when the text raises no such doubt — an ordinary " +
              "post about a real film must not carry one.",
          },
        },
        required: ["movie_title", "release_year", "confidence_score", "media_type"],
      },
    },
    list_title: {
      type: Type.STRING,
      nullable: true,
      description:
        "When the text is a curated/ranked list of multiple films (e.g. a " +
        "'Top 10 Horror Films' countdown, a 'Best of' roundup, a themed " +
        "watchlist), a short human-readable title suitable for naming a " +
        "playlist — e.g. 'Top 10 Horror Films of All Time'. Null when the " +
        "text is not a list (a single film mention, a review of one movie, " +
        "unrelated content).",
    },
  },
  required: ["movies"],
};

const SYSTEM_PROMPT =
  "You are a film and television identification expert. Given any text — social media captions, " +
  "reviews, lists, or freeform prose — extract every film and television series " +
  "referenced. For each one return its canonical title, the four-digit release year " +
  "(first air year for a series; leave empty if genuinely unknown), a media_type of " +
  "'movie' or 'tv', and a confidence_score from 0.0 to 1.0 " +
  "reflecting how certain you are this is a real film or series reference and not a " +
  "song, book, or figure of speech. Exclude short films. " +
  "Never extract pornographic titles, whatever the source says — not as a match, not at a low confidence score. \n\n" +
  "The confidence_score must ALSO reflect whether the film is what the text is " +
  "actually about. A film the text discusses, reviews, recommends or lists scores " +
  "high. A film named only in passing scores 0.3 or below — a comparison ('I don't " +
  "remember this scene from X', 'this looks like X'), a joke, a cast or crew " +
  "member's other credits, 'from the director of X', or 'if you liked X'. Score it " +
  "low even when it is unmistakably a real film and you have identified it " +
  "perfectly: whether you recognised it is not the question, whether the person " +
  "sharing this wants it is. This does not apply to lists — every film in a 'Top N' " +
  "or curated list is a subject of the text and scores high.\n\n" +
  "If the text is a 'Top N', countdown, ranked, or curated list of titles " +
  "(e.g. 'Top 10 Horror Films of All Time', 'My 5 favorite heist movies', " +
  "'what I watched in 2025'), you MUST extract every single title in the " +
  "list, not just the first few — count the items and keep going until " +
  "you've covered all of them, even if the list runs to 10, 20, or more " +
  "entries. Also set list_title to a short, human-readable name for the list " +
  "(e.g. 'Top 10 Horror Films of All Time') so it can be used as a playlist " +
  "name. If the text is not a list — a single film mention, a review of one " +
  "title, or unrelated content — set list_title to null.\n\n" +
  // Spelled out because the rest of this prompt, and most of the text it is
  // given, talks about films: a pasted watchlist is a flat list of names
  // with nothing to say which are series, and the model asked to extract
  // "every title in the list of films" will quietly leave the series out
  // or return them as media_type 'movie'. Neither shows up as an error.
  "TELEVISION COUNTS. A pasted watchlist mixes films and series with no " +
  "marking — a bare line reading 'Chernobyl', 'Shogun', 'Severance' or " +
  "'The Bear' is a series and must be returned, with media_type 'tv', not " +
  "skipped and not labelled 'movie'. Decide each title on what it IS, not " +
  "on what the surrounding text calls the list: a list headed 'films' " +
  "routinely contains series. A title that exists as both ('Fargo', " +
  "'Shogun', 'Mare of Easttown') takes the kind the year points at, and " +
  "the more likely kind when there is no year.";

/**
 * Uses Gemini 2.5 Flash with a structured JSON schema to extract movie
 * references (title, release_year, confidence_score) from arbitrary text,
 * plus a list_title when the text is a curated/ranked list of films.
 */
export async function extractMoviesWithGemini(
  text: string
): Promise<GeminiExtractionResult> {
  const ai = getClient();

  const response = await withGeminiRetry("caption-text", () =>
    ai.models.generateContent({
      model: GEMINI_TEXT_MODEL,
      contents: [
        {
          role: "user",
          parts: [{ text: `${SYSTEM_PROMPT}\n\nText to analyse:\n${text}` }],
        },
      ],
      config: {
        responseMimeType: "application/json",
        responseSchema: RESPONSE_SCHEMA,
        temperature: 0,
      },
    }));

  // Safely parse the structured response
  const raw = response.text ?? "{}";
  let parsed: GeminiResponse;
  try {
    parsed = JSON.parse(raw) as GeminiResponse;
  } catch {
    throw new Error(
      `Gemini returned non-JSON output: ${raw.slice(0, 200)}`
    );
  }

  const movies = Array.isArray(parsed.movies) ? parsed.movies : [];

  const mapped = movies
    .filter(
      (m) =>
        m != null &&
        typeof m.movie_title === "string" &&
        m.movie_title.trim().length > 0
    )
    .map((m) => {
      const raw_score = Number(m.confidence_score);
      const confidence_score = Number.isFinite(raw_score)
        ? Math.min(1, Math.max(0, raw_score))
        : 0;
      return {
        movie_title: m.movie_title.trim(),
        release_year: (m.release_year ?? "").trim(),
        confidence_score,
        // The kind, which this mapper used to leave behind.
        //
        // RESPONSE_SCHEMA requires media_type and the model returns it, but
        // the object built here was assembled field by field and that field
        // was never copied — so every title extracted from text left as
        // undefined, and "absent means film" sent all of them to
        // /search/movie.
        //
        // Nothing downstream could notice. The pipeline does look in the
        // other id space when the first search MISSES, but a series rarely
        // misses as a film: "Chernobyl", "Severance" and "Fargo" all return
        // real films, so the fallback never ran and the series came back as
        // an unrelated film with a similar name. That is worse than being
        // dropped, and it is why no error appeared anywhere.
        //
        // Same rule as the image extractor, which did copy it: only a
        // literal "tv" or "movie" counts, and anything else is left
        // undefined so the behaviour is the old film-only one rather than
        // a guess.
        ...(m.media_type === "movie" || m.media_type === "tv"
          ? { media_type: m.media_type }
          : {}),
      };
    });

  // Only treat list_title as meaningful when Gemini actually found more than
  // one film — a single-match "list" is just a regular mention.
  const list_title =
    mapped.length > 1 && typeof parsed.list_title === "string" && parsed.list_title.trim().length > 0
      ? parsed.list_title.trim()
      : null;

  return { movies: mapped, list_title };
}
