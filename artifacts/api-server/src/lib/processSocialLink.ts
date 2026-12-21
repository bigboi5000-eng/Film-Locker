/**
 * processSocialLink.ts
 *
 * Main entry point fired whenever a user submits a social media URL.
 *
 * Pipeline (in order, first success wins):
 *
 *  -1. Mixed-text extraction (e.g. Google's share format):
 *        Some share intents deliver "Film Title https://share.google/abc"
 *        We extract the URL and use the title text as a fast-path search query.
 *
 *   0. Google / Bing search URL:
 *        Extract the `q=` search query → Gemini text pipeline → TMDB → DB
 *        (Fast path — no search grounding needed, we already have the text.)
 *
 *   0.5. Direct page caption scrape (pageCaptionScraper.ts):
 *        Free HTTP GET for the page's og:description — no API cost, no
 *        Google index dependency. This is the step that actually finds
 *        Instagram/TikTok/YouTube/Facebook captions most reliably, since
 *        Google's index of Instagram in particular is unreliable (login
 *        walls keep much of it out) — step 1 below regularly finds nothing
 *        for Instagram posts that this step picks up directly from the page.
 *
 *   0.75. Preview image (previewImageExtractor.ts):
 *        The post's og:image — a reel's cover frame — read by the same
 *        extractor the in-app camera uses. This is the only part of an
 *        Instagram post's content the platform will serve this server: the
 *        HTML holds no og:video, no mp4 URL and no comments, and yt-dlp is
 *        refused the media, but the cover image is on their CDN behind a
 *        plain signed URL. On a film account it is usually a still from the
 *        film, often with the title over it.
 *
 *   0.9. Instagram via Apify (apifyInstagram.ts):
 *        The post fetched from residential infrastructure instead of from
 *        here, because Instagram stopped answering this server at all — a
 *        reel redirects to /accounts/login/, so steps 0.5 and 0.75 above
 *        read a login page and correctly find nothing in it. Returns the
 *        post's content rather than its markup: caption, hashtags,
 *        comments, the cover frame and the mp4, all on plain CDN URLs.
 *
 *        Read in that order and separately. The caption is the only part
 *        the author wrote and almost always names the film; comments are
 *        tried only when it names nothing, because they are equally full of
 *        jokes about other films and merging them into a caption that
 *        worked adds a wrong film beside the right one.
 *
 *        Costs a fraction of a penny per run, so it sits behind the free
 *        attempts: if Instagram relaxes, those start working again and this
 *        stops being reached on its own. Needs APIFY_TOKEN; without it the
 *        pipeline behaves exactly as it did before.
 *
 *   1. Gemini + Google Search grounding (skipped for Instagram and TikTok):
 *        Gemini searches Google to find out what the URL is about, then
 *        identifies any films referenced. Fallback for content the direct
 *        scrape above couldn't reach (private/login-walled pages) or
 *        platforms without a specific scraper. Skipped for Instagram —
 *        Google's index of Instagram is too sparse for this to reliably
 *        find anything, and grounding-by-search asks Gemini to guess at
 *        content it can't verify rather than analyse content it was
 *        actually given. Also skipped for TikTok: TikTok's anti-bot checks
 *        frequently block the step-0.5 scrape when it runs from a cloud
 *        server IP (the same class of block Instagram gets), which used to
 *        route nearly every TikTok link through this step — and Google
 *        Search grounding has a much stricter, separate quota from Gemini's
 *        plain calls, shared across every user and platform. Burning it on
 *        TikTok links starved other platforms that actually depend on it
 *        (Twitter/X, Facebook, generic sites) once it ran out for the day.
 *        TikTok is well supported by yt-dlp, so it goes straight from step
 *        0.5 to the audio/video steps below instead, which is also a more
 *        reliable signal than a web search guessing at the post's content.
 *
 *   2. yt-dlp audio fallback:
 *        Downloads the audio track, sends it to Gemini 2.5 Flash via the
 *        Files API for native multimodal film extraction. Catches private
 *        or very-new content that Gemini's search index hasn't indexed yet,
 *        as long as the films are narrated aloud.
 *
 *   3. yt-dlp video fallback:
 *        Downloads the full video and sends it to Gemini natively so it can
 *        read on-screen text — catches silent "Top N" countdown posts where
 *        the list is shown as on-screen graphics with no voiceover, which
 *        step 2 would miss entirely. Slower/costlier, so it only runs when
 *        steps 1 and 2 both come up empty.
 *
 *        On Instagram both download steps back off: the platform turns this
 *        server's anonymous requests away in spells, and while one is on
 *        each attempt is a timeout spent getting nowhere. So a refusal
 *        skips them for the next half hour, after which one reel tries
 *        again — the spells end, and this is the only route that reads the
 *        video itself. YT_DLP_COOKIES_FILE removes the problem entirely.
 *        TikTok is unaffected. See ytDlp.ts.
 *
 *   4. Nothing worked → return an empty result (never throws).
 *
 * The `source` field tells the UI how movies were found:
 *   "caption"   — search query or Gemini URL analysis found something
 *   "image"     — the post's preview image, read by Gemini
 *   "audio"     — yt-dlp + Gemini native audio understanding
 *   "video"     — yt-dlp + Gemini native video understanding (on-screen text)
 *   "none"      — all steps returned empty
 */

import { unlinkSync } from "node:fs";
import { fetchPageCaption, detectPlatform } from "./pageCaptionScraper";
import { extractMoviesFromPreviewImage, extractMoviesFromImageUrl } from "./previewImageExtractor";
import { buildImageContext } from "./imageExtractor";
import {
  hasApifyToken,
  fetchInstagramPostViaApify,
  captionText,
  commentsText,
} from "./apifyInstagram";
import { readCaptionPromise, buildAudioContext, LIST_DELIVERED_MIN } from "./captionPromise";
import { isPubliclyFetchableUrl } from "./safeUrl";
import { analyzeUrlForFilms } from "./geminiUrlAnalyzer";
import {
  extractMoviesFromAudio,
  extractMoviesFromMediaUrl,
  extractMoviesFromAudioFile,
  startAudioDownload,
} from "./audioExtractor";
import { extractMoviesFromVideo } from "./videoExtractor";
import {
  hasYtDlpCookies,
  instagramMediaBlocked,
  noteInstagramMediaBlocked,
  looksLikeInstagramRefusal,
} from "./ytDlp";
import {
  runMoviePipeline,
  enrichAndSaveMatches,
  type PipelineResult,
} from "./moviePipeline";
import { fetchRedditPost, isRedditUrl, redditThreadText } from "./redditPost";

export type SocialLinkSource = "caption" | "image" | "audio" | "video" | "none";

export interface ProcessSocialLinkResult extends PipelineResult {
  source: SocialLinkSource;
  /** The text or search query used, when source is "caption"; null otherwise. */
  text: string | null;
}

type WarnFn = (data: Record<string, unknown>, msg: string) => void;

// ── Timing ────────────────────────────────────────────────────────────────────

/**
 * Times a stage and logs how long it took.
 *
 * The pipeline is a chain of fallbacks with wildly different costs — a
 * caption scrape is milliseconds, a video download and Gemini upload is tens
 * of seconds — and from the outside all you see is one long wait. Without
 * per-stage numbers, "identification is slow" cannot be acted on: there is no
 * way to tell a slow download from a slow model call from a slow TMDB fan-out.
 */
async function timed<T>(
  label: string,
  warn: WarnFn | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await fn();
  } finally {
    warn?.({ stage: label, ms: Date.now() - startedAt }, `processSocialLink: ${label} took ${Date.now() - startedAt}ms`);
  }
}

// ── Mixed-text helpers ────────────────────────────────────────────────────────

/**
 * Google's Android share feature sends text like:
 *   "The Long Goodbye https://share.google/DrzfONL1wXppCXRwT"
 *
 * This helper extracts the URL and the leading title text so we can:
 *   1. Use the title as a fast-path text pipeline search (most reliable)
 *   2. Fall back to analysing the URL directly if the title yields nothing
 *
 * Returns null if the input already starts with "http" (plain URL, no-op).
 */
function extractUrlFromMixedText(input: string): { url: string; titleHint: string | null } | null {
  const trimmed = input.trim();
  if (trimmed.startsWith("http")) return null; // already a URL
  const match = trimmed.match(/(https?:\/\/[^\s]+)/);
  if (!match) return null;
  const url = match[1].replace(/[.,!?;:]+$/, ""); // strip trailing punctuation
  const titleHint = trimmed.slice(0, match.index).trim() || null;
  return { url, titleHint };
}

// ── Search URL helpers ────────────────────────────────────────────────────────

/**
 * share.google links are Google's short-link redirector for shared search
 * results — the actual destination is almost always a real
 * google.com/search?q=... page, which extractSearchQuery() below already
 * handles reliably. Without resolving the redirect first, a share.google
 * link falls through to page-caption scraping, Gemini URL grounding, and
 * yt-dlp — none of which have anything real to find on a redirect-only
 * link (yt-dlp in particular gets an outright 429 from Google itself when
 * it tries to treat the short link as a video page, unrelated to any
 * Gemini quota).
 */
async function resolveShareGoogleLink(url: string): Promise<string> {
  try {
    const { hostname } = new URL(url);
    if (!hostname.toLowerCase().endsWith("share.google")) return url;
    const res = await fetch(url, {
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
    });
    void res.body?.cancel?.();
    return res.url || url;
  } catch {
    return url;
  }
}

/**
 * If the URL is a Google or Bing search results page, return the search query.
 * Otherwise return null so the caller proceeds to Gemini URL analysis.
 *
 * Examples:
 *   https://www.google.com/search?q=inception+2010   → "inception 2010"
 *   https://www.bing.com/search?q=parasite+film      → "parasite film"
 *
 * Also handles Google's automated-traffic block page
 * (google.com/sorry/index?continue=<the real URL you were headed to>&...) —
 * server-side requests to Google Search get this instead of real results
 * disturbingly often. We can't get past the CAPTCHA, but the block page's
 * own `continue` param already contains the real destination URL — including
 * its `q=` search query — so the query is recoverable without ever loading
 * the actual search page.
 */
function extractSearchQuery(url: string): string | null {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();

    if (h.includes("google.") && u.pathname.startsWith("/sorry")) {
      const dest = u.searchParams.get("continue");
      if (!dest) return null;
      try {
        const destUrl = new URL(dest);
        return destUrl.searchParams.get("q") ?? destUrl.searchParams.get("query") ?? null;
      } catch {
        return null;
      }
    }

    const isSearch =
      (h.includes("google.") && u.pathname.startsWith("/search")) ||
      (h.includes("bing.com") && u.pathname.startsWith("/search"));
    if (!isSearch) return null;
    return u.searchParams.get("q") ?? u.searchParams.get("query") ?? null;
  } catch {
    return null;
  }
}

// ── Main export ───────────────────────────────────────────────────────────────

/**
 * Process a social media / search URL end-to-end.
 * Never throws — all errors are caught and result in a graceful empty response.
 */
export async function processSocialLink(
  urlOrText: string,
  warn?: WarnFn,
  dryRun = false,
  clerkUserId = "",
  supportsTv = false,
): Promise<ProcessSocialLinkResult> {

  // ── Pre-step: extract URL from mixed text (e.g. Google share format) ──────
  // Handles "Film Title https://share.google/..." sent by Google's share intent.
  let url = urlOrText.trim();
  const mixed = extractUrlFromMixedText(url);
  if (mixed) {
    url = mixed.url;
    if (mixed.titleHint) {
      warn?.({ url, titleHint: mixed.titleHint }, "processSocialLink: mixed-text share detected — trying title as search query first");
      try {
        const { matches, saved, listTitle } = await runMoviePipeline(mixed.titleHint, warn, dryRun, clerkUserId, true, { sourceUrl: url, supportsTv });
        if (matches.length > 0) {
          warn?.({ matchCount: matches.length }, "processSocialLink: title text pipeline succeeded");
          return { source: "caption", text: mixed.titleHint, matches, saved, listTitle };
        }
        warn?.({ titleHint: mixed.titleHint }, "processSocialLink: title text pipeline returned no matches — continuing with URL");
      } catch (err) {
        warn?.({ titleHint: mixed.titleHint, err }, "processSocialLink: title text pipeline failed — continuing with URL");
      }
    }
  }

  // Everything past this point either fetches `url` from the server or hands
  // it to yt-dlp, so this is the one place to establish it points somewhere
  // public. The request body only checks the URL is well-formed, which
  // accepts loopback, link-local (cloud metadata), Railway's private network
  // and file:// — see safeUrl.ts.
  if (!isPubliclyFetchableUrl(url)) {
    warn?.({ url }, "processSocialLink: refusing non-public URL");
    return { source: "none", text: null, matches: [], saved: [], listTitle: null };
  }

  // A share.google link with no useful title hint (or one Gemini didn't
  // recognize) still needs resolving before the search-URL fast path below
  // has a chance — see resolveShareGoogleLink() for why.
  const resolvedUrl = await resolveShareGoogleLink(url);
  if (resolvedUrl !== url) {
    // Re-check after following redirects — the destination is chosen by
    // whoever the link points at, not by the check above.
    if (!isPubliclyFetchableUrl(resolvedUrl)) {
      warn?.({ url, resolvedUrl }, "processSocialLink: redirect resolved to a non-public URL — refusing");
      return { source: "none", text: null, matches: [], saved: [], listTitle: null };
    }
    warn?.({ url, resolvedUrl }, "processSocialLink: resolved share.google redirect");
    url = resolvedUrl;
  }

  // ── Step 0: Google / Bing search URL (fast path) ──────────────────────────
  const searchQuery = extractSearchQuery(url);
  if (searchQuery) {
    warn?.({ url, searchQuery }, "processSocialLink: search URL detected — running text pipeline on query");
    try {
       const { matches, saved, listTitle } = await runMoviePipeline(searchQuery, warn, dryRun, clerkUserId, true, { sourceUrl: url, supportsTv });
       warn?.({ matchCount: matches.length }, "processSocialLink: search query pipeline complete");
       return { source: "caption", text: searchQuery, matches, saved, listTitle };
     } catch (err) {
       warn?.({ url, searchQuery, err }, "processSocialLink: search query pipeline failed");
       return { source: "none", text: searchQuery, matches: [], saved: [], listTitle: null };
    }
  }

  // Instagram and TikTok skip Gemini's search grounding (see step 1 below),
  // which means the caption scrape is the only thing standing between them
  // and the audio download — and their anti-bot checks block that scrape
  // from a cloud IP often enough that the download is usually needed. So
  // start it now, concurrently with the caption attempt, instead of after
  // it has failed. Downloading spends bandwidth and a temp file, not Gemini
  // quota, so a speculative one that turns out to be unnecessary is cheap
  // next to making every user wait for it in series.
  const skipGrounding = detectPlatform(url) === "instagram" || detectPlatform(url) === "tiktok";

  // Instagram turns this server's anonymous requests away in spells, saying
  //
  //   The webpage request was redirected to the login page. You have
  //   exceeded the rate-limit for accessing posts anonymously.
  //
  // While a spell is on, every download attempt costs a timeout and gets
  // nowhere — three of them per reel here, counting the speculative one
  // below and steps 2 and 3. But the spells end, and the download is the
  // only route that reads the video itself, so this backs off instead of
  // writing the platform off: the first reel after the window tries, and if
  // it is refused the next half hour goes straight to the routes that work.
  // See ytDlp.ts. TikTok is unaffected — it downloads from the server
  // without complaint.
  // Apify changes this calculation on Instagram. It returns the caption, the
  // comments, the cover frame and the mp4's own CDN URL — strictly more than
  // yt-dlp could get even on a good day, and it is not refused. So where a
  // token is configured the download routes are not a fallback at all, they
  // are a slower way to fail: skipped outright rather than backed off.
  //
  // The back-off below still governs the case with no token, where a refused
  // download is all there is and is worth retrying periodically.
  const isInstagram = detectPlatform(url) === "instagram";
  const apifyCoversInstagram = isInstagram && hasApifyToken();

  // Reddit is excluded outright rather than backed off. It refuses yt-dlp
  // without an account —
  //
  //     ERROR: [Reddit] Account authentication is required.
  //
  // — and no amount of retrying changes that, while the .json step above has
  // already read the post's actual text, which is what a Reddit post about
  // films consists of. The download was never going to answer the question
  // and only ever produced that error.
  const isReddit = isRedditUrl(url);

  const canDownloadMedia =
    !isReddit &&
    (!isInstagram ||
      hasYtDlpCookies() ||
      (!apifyCoversInstagram && !instagramMediaBlocked()));

  if (!canDownloadMedia) {
    warn?.(
      { url },
      isReddit
        ? "processSocialLink: Reddit refuses yt-dlp without an account — the post was read as text instead"
        : apifyCoversInstagram
          ? "processSocialLink: Instagram served by Apify — skipping the yt-dlp routes it supersedes"
          : "processSocialLink: Instagram download refused recently — backing off, caption and preview image only",
    );
  }

  /** Start the back-off when a failure is Instagram turning us away. */
  const noteIfRefusal = (err: unknown) => {
    if (isInstagram && !hasYtDlpCookies() && looksLikeInstagramRefusal(err)) {
      noteInstagramMediaBlocked();
      warn?.({ url }, "processSocialLink: Instagram refused the download — skipping it for the next 30 minutes");
    }
  };

  const audioDownload = skipGrounding && canDownloadMedia
    ? (() => {
        const startedAt = Date.now();
        const p = startAudioDownload(url);
        // Attach handlers now so a rejection can never surface as an
        // unhandled rejection while the caption path is still running.
        p.then(
          () => warn?.({ stage: "audio-download", ms: Date.now() - startedAt }, "processSocialLink: speculative audio download finished"),
          (err) => {
            warn?.({ err, ms: Date.now() - startedAt }, "processSocialLink: speculative audio download failed");
            noteIfRefusal(err);
          },
        );
        return p;
      })()
    : null;

  /** Delete a speculative download that turned out not to be needed. */
  /**
   * An answer good enough to return, from a caption that promised more
   * than it delivered.
   *
   * "10/10 movies" yielding two titles has not given you the list — it
   * has given you whatever was title-shaped in the caption, which on
   * Instagram is as often a hashtag or a tagged account as a film. Held
   * rather than returned, so the clip itself gets a turn; returned at
   * the end if nothing beats it, because two films is still better than
   * the empty-handed answer this used to fall through to.
   */
  interface HeldAnswer {
    result: ProcessSocialLinkResult;
    count: number;
    from: string;
  }
  let held: HeldAnswer | null = null;
  /**
   * Read through a function on purpose. `held` is only ever assigned
   * inside settleCaption's closure, which TypeScript's flow analysis
   * cannot see — read directly it narrows to `null` at every later use
   * and the property accesses stop compiling.
   */
  const heldCount = (): number => held?.count ?? 0;
  const heldAnswer = (): HeldAnswer | null => held;

  /**
   * Take a caption's matches, or hold them and keep looking.
   *
   * Returns null when the caller should carry on down the pipeline.
   */
  /**
   * Set once a caption has announced a list it did not deliver.
   *
   * While it is true, NO source answers until the clip's own audio has
   * had its turn — not the comments, and not a thumbnail. That is the
   * difference between this and the first attempt, which held only the
   * caption and was promptly answered by the preview image three steps
   * later: a cover frame names one film because that is all a single
   * frame can name, and one film is not the ten the caption promised.
   */
  let listPromised = false;

  /**
   * Take a result, or hold it and keep looking.
   *
   * Returns null when the caller should carry on down the pipeline.
   * Every stage that can answer goes through this, so the ordering rule
   * lives in one place rather than in each of them.
   */
  const settle = (
    result: ProcessSocialLinkResult,
    from: string,
  ): ProcessSocialLinkResult | null => {
    const count = result.matches.length;

    // Nothing promised a list, so the pipeline's ordinary order stands:
    // first source to name a film wins.
    if (!listPromised) {
      discardAudioDownload();
      return result;
    }

    // A list was promised and the clip has not been heard yet. Hold the
    // best answer so far and carry on — the audio is the only source
    // that can name ten films, and it is downstream of here.
    if (!audioTried) {
      if (!held || count > held.count) held = { result, count, from };
      warn?.(
        { url, from, count, best: heldCount() },
        "processSocialLink: a list was promised and the clip has not been heard — holding this and carrying on",
      );
      return null;
    }

    // The clip has had its turn. Longest answer wins; a held one that is
    // still longer is returned at the end.
    if (count >= heldCount()) {
      discardAudioDownload();
      return result;
    }
    warn?.(
      { url, from, count, held: heldCount() },
      "processSocialLink: found fewer than what is already held — keeping the held answer",
    );
    return null;
  };

  /**
   * The line a stage logs when it did NOT answer.
   *
   * Two completely different things arrive here: a stage that genuinely
   * read nothing, and a stage that read films and had them held because a
   * list was promised and the clip has not been heard yet. Reporting both
   * as "found no films" is how the last two debugging rounds were spent
   * looking at the wrong stage — the log said the preview image had found
   * no films on a post where it had found some and settle was holding
   * them. Every stage goes through this now so no stage can lie again.
   */
  const fellThrough = (matchCount: number, nothing: string, heldLine: string) =>
    warn?.(
      { url, matchCount, held: heldCount() },
      matchCount > 0 ? heldLine : nothing,
    );

  /**
   * Set the "a list was promised" flag from a caption, whatever its pipeline
   * managed to get out of it.
   *
   * Called with a count of ZERO too, and that is the case that matters most.
   * A caption reading "4 films I always recommend" that yields NO titles is
   * the strongest signal there is that the list is spoken aloud or shown on
   * screen rather than written down — and it was the one caption that
   * skipped the hold entirely, because the promise used to be read only
   * inside `if (matches.length > 0)` by way of settleCaption. Nothing set
   * the flag, so the preview image answered on sight and the clip was never
   * heard: the exact post this was all meant to fix.
   */
  const notePromisedList = (caption: string, count: number, from: string) => {
    if (listPromised) return;
    const promise = readCaptionPromise(caption);
    if (!promise.promisesList || count >= LIST_DELIVERED_MIN) return;
    listPromised = true;
    warn?.(
      { url, from, count, reason: promise.reason },
      "processSocialLink: caption promised a list and named too few — reading the clip before anything else answers",
    );
  };

  /** A caption, which is also where the promise of a list comes from. */
  const settleCaption = (
    caption: string,
    result: ProcessSocialLinkResult,
    from: string,
  ): ProcessSocialLinkResult | null => {
    notePromisedList(caption, result.matches.length, from);
    return settle(result, from);
  };

  /**
   * Whether the head-start download has already been handed to Gemini.
   *
   * The audio can now be read in TWO places — early, when a caption
   * promises a list it does not name, and at step 2 as the ordinary
   * fallback — and the file is deleted by whichever gets it first.
   */
  let audioTried = false;

  const discardAudioDownload = () => {
    audioDownload?.then(
      (path) => { try { unlinkSync(path); } catch { /* already gone */ } },
      () => { /* it failed; nothing to clean up */ },
    );
  };

  // ── Step 0.5: direct page caption scrape (free, no API cost) ─────────────
  // Fetches og:description directly from the page — catches Instagram/TikTok/
  // YouTube/Facebook captions that Google hasn't indexed (Instagram especially).
  // The scrape and the pipeline that reads its result are caught separately.
  // Sharing one catch reported a failed Gemini call as "page caption scrape
  // failed", which sent an investigation after the scraper when the scrape
  // had in fact worked perfectly and it was Gemini that had refused.
  let pageCaption: string | null = null;
  try {
    pageCaption = await timed("caption-scrape", warn, () => fetchPageCaption(url));
  } catch (err) {
    warn?.({ url, err }, "processSocialLink: page caption scrape failed");
  }

  if (pageCaption) {
    warn?.({ url, captionPreview: pageCaption.slice(0, 300) }, "processSocialLink: page caption scrape succeeded");
    try {
      const { matches, saved, listTitle } = await timed("caption-pipeline", warn, () =>
        runMoviePipeline(pageCaption!, warn, dryRun, clerkUserId, false, { sourceUrl: url, supportsTv }));
      // BEFORE the match test, not inside it. A caption that promises a list
      // and names nothing at all still promised a list.
      notePromisedList(pageCaption!, matches.length, "page-caption");
      if (matches.length > 0) {
        warn?.(
          { matchCount: matches.length, titles: matches.map((m) => m.movie_title).slice(0, 12) },
          "processSocialLink: page caption pipeline succeeded",
        );
        const settled = settleCaption(
          pageCaption!,
          { source: "caption", text: pageCaption, matches, saved, listTitle },
          "page-caption",
        );
        if (settled) return settled;
      }
      fellThrough(
        matches.length,
        "processSocialLink: page caption found no films — falling back",
        "processSocialLink: page caption's films are held — carrying on to the clip",
      );
    } catch (err) {
      warn?.({ url, err }, "processSocialLink: caption pipeline failed — falling back");
    }
  } else {
    warn?.({ url }, "processSocialLink: page caption scrape found nothing — falling back");
  }

  // ── Step 0.6: Reddit, read as text ───────────────────────────────────────
  // Before the downloads, because a Reddit post about films is text and not
  // a video, and asking yt-dlp for it is both the most expensive attempt and
  // the one Reddit refuses outright ("Account authentication is required").
  //
  // The post and its comments go together, in one call. This used to read
  // the post first and the comments only if it named nothing, which is
  // Instagram's rule and wrong here: half the Reddit threads worth sharing
  // are a QUESTION — "your no-skip spooky season films" — where the post
  // names one film or none and the whole answer is underneath it. For
  // exactly those, returning as soon as the post matched meant the thing
  // the person shared it for was never read.
  if (isRedditUrl(url)) {
    try {
      const post = await timed("reddit-json", warn, () => fetchRedditPost(url, warn));
      if (post) {
        const thread = redditThreadText(post);
        if (thread) {
          const { matches, saved, listTitle } = await timed("reddit-thread-pipeline", warn, () =>
            runMoviePipeline(thread, warn, dryRun, clerkUserId, false, { sourceUrl: url, supportsTv }));
          if (matches.length > 0) {
            warn?.(
              { url, matchCount: matches.length, comments: post.comments.length },
              "processSocialLink: reddit thread found films"
            );
            // Through settle like everything else. A Reddit post can
            // promise a list too ("10/10 movies"), and the thread under
            // it is the audience — the same kind of source as Instagram's
            // comments, which hold. The last two rounds of this bug were
            // each a stage nobody had routed through the rule; this was
            // the last one left.
            const settled = settle(
              { source: "caption", text: thread, matches, saved, listTitle },
              "reddit-thread",
            );
            if (settled) return settled;
          }
        }
        warn?.(
          { url, comments: post.comments.length, held: heldCount() },
          post.comments.length === 0
            ? "processSocialLink: reddit found no films, and the actor returned no comments — check whether it supports them"
            : heldCount() > 0
              ? "processSocialLink: reddit thread's films are held — carrying on to the clip"
              : "processSocialLink: reddit found no films — falling back"
        );
      }
    } catch (err) {
      warn?.({ url, err }, "processSocialLink: reddit read failed — falling back");
    }
  }

  // ── Step 0.75: the post's preview image ──────────────────────────────────
  // The cover frame, via og:image. For Instagram this is the only piece of
  // the post's actual content the platform will serve this server: a reel's
  // HTML carries no og:video, no mp4 URL anywhere in it, and no comments,
  // while yt-dlp is refused the media outright — but the cover image sits on
  // their CDN behind a plain signed URL that an ordinary GET fetches fine.
  //
  // On a film account that frame is usually a still from the film, often
  // with the title set over it, and the image extractor reads both. It runs
  // before the downloads because it is cheaper than either and, on the
  // platform that needs it most, the downloads cannot succeed at all.
  //
  // SKIPPED ENTIRELY on Instagram when Apify is about to run, and deferred
  // to the end of that branch. Two things are wrong with reading it here.
  //
  // It is the same picture twice: step 0.9c reads the cover frame off
  // Apify's own CDN URL, so this is seven seconds spent on a duplicate.
  //
  // Worse, it is the WORSE of the two reads. 0.9c passes the caption and
  // the comments to the model as context, which is what lets it set
  // `caveat` on something AI-generated or fan-made; this call passes
  // nothing. And a picture is the least checkable source there is — a
  // misrecognised SCENE comes back as a real film at high confidence and
  // resolves at TMDB, so it looks correct all the way into the locker.
  // Least checkable and least informed should not run third.
  //
  // It is still the fallback when Apify returns no post at all, which is
  // what tryPagePreviewImage below is for.
  const tryPagePreviewImage = async (): Promise<ProcessSocialLinkResult | null> => {
    try {
      let previewMatched = 0;
      const preview = await timed("preview-image", warn, () => extractMoviesFromPreviewImage(url));
      if (preview && preview.movies.length > 0) {
        warn?.(
          { url, matchCount: preview.movies.length, titles: preview.movies.map((m) => m.movie_title).slice(0, 12) },
          "processSocialLink: preview image found films",
        );
        const { matches, saved, listTitle } =
          await enrichAndSaveMatches(preview.movies, warn, dryRun, clerkUserId, preview.list_title, { sourceUrl: url, supportsTv });
        previewMatched = matches.length;
        if (matches.length > 0) {
          // Through settle, because a cover frame is not a list either: it
          // names the one film it shows, and on a "10/10 movies" post that
          // is one of ten. This is the step that answered the reported
          // post, seven seconds before the audio would have.
          const settled = settle({ source: "image", text: null, matches, saved, listTitle }, "preview-image");
          if (settled) return settled;   // returns from tryPagePreviewImage
        }
      }
      fellThrough(
        previewMatched,
        "processSocialLink: preview image found no films — falling back",
        "processSocialLink: preview image's films are held — carrying on to the clip",
      );
    } catch (err) {
      warn?.({ url, err }, "processSocialLink: preview image extraction failed — falling back");
    }
    return null;
  };

  if (apifyCoversInstagram) {
    warn?.(
      { url },
      "processSocialLink: Apify reads the same frame with the caption beside it — the page preview image waits until Apify has run",
    );
  } else {
    const settled = await tryPagePreviewImage();
    if (settled) return settled;
  }

  // ── Step 0.9: Instagram via Apify ────────────────────────────────────────
  // Everything above this asks Instagram directly, and Instagram no longer
  // answers this server: a reel now redirects to /accounts/login/, with no
  // og:description and no og:image, which is why the two steps above came
  // up empty rather than because the post held nothing. Apify fetches it
  // from residential infrastructure instead and returns the post's content,
  // which is both more than the markup held and no longer refusable.
  //
  // It costs a fraction of a penny per run, so it sits behind the free
  // attempts rather than in front of them — if Instagram ever relaxes, the
  // scrape above starts working again and this stops being reached without
  // anyone changing anything.
  //
  // The caption is read first and alone. It is the only part an author
  // wrote, and where a film is named it is nearly always there. Comments
  // only run if the caption named nothing: they are where these accounts'
  // audiences answer "movie name?", but they are also full of jokes about
  // other films, and blending them into a caption that already worked would
  // put a second, wrong film in somebody's list.
  let apifyReadThePost = false;
  if (isInstagram && hasApifyToken()) {
    try {
      const post = await timed("apify-instagram", warn, () =>
        fetchInstagramPostViaApify(url, warn));

      if (post) {
        apifyReadThePost = true;
        // 0.9a — the caption, on its own.
        const caption = captionText(post);
        if (caption) {
          const { matches, saved, listTitle } = await timed("apify-caption-pipeline", warn, () =>
            runMoviePipeline(caption, warn, dryRun, clerkUserId, false, { sourceUrl: url, supportsTv }));
          if (matches.length > 0) {
            warn?.(
              { url, matchCount: matches.length, titles: matches.map((m) => m.movie_title).slice(0, 12) },
              "processSocialLink: Apify caption found films",
            );
            const settled = settleCaption(
              caption,
              { source: "caption", text: caption, matches, saved, listTitle },
              "apify-caption",
            );
            if (settled) return settled;
          }
          fellThrough(
            matches.length,
            "processSocialLink: Apify caption named no films — trying comments",
            "processSocialLink: Apify caption's films are held — reading the clip first",
          );
        }

        /**
         * 0.9a½ — the clip's own audio, when the caption promised films
         * and named none.
         *
         * "10/10 movies" over a reel that recites ten titles aloud is
         * the case. The caption names nothing, so the step above finds
         * nothing, and the post falls to the comments — which on a list
         * post are the worst source in the pipeline. Underneath a
         * caption like that the audience names its own favourites,
         * argues and jokes, and whatever surfaces first is somebody
         * else's list rather than the one in the clip.
         *
         * The audio has the real answer and is already downloading, so
         * this costs no time it was not going to spend. Only the ORDER
         * changes: comments still run below if the audio gives nothing.
         * That is why the test for "promises a list" can afford to be
         * generous — a wrong guess rearranges two steps that both
         * happen anyway.
         */
        /**
         * The mp4, which Apify hands over and nothing has ever used.
         *
         * This is the gap that made the reported post unanswerable. On
         * Instagram with an Apify token canDownloadMedia is FALSE —
         * "Apify supersedes the yt-dlp routes" — and it does supersede
         * them for the caption, the comments and the cover frame. It
         * does not transcribe audio. So a reel whose films are only
         * ever spoken aloud had no route at all: no audio step, no
         * video step, and three text sources that never heard it.
         *
         * Apify returns the mp4 on a plain CDN URL, which is not the
         * page yt-dlp gets turned away from — it is a file. Reading the
         * audio off THAT costs nothing in anti-bot terms and gives the
         * platform the one source it was missing.
         */
        const mediaUrl = post.videoUrl;
        const canHearClip = Boolean(mediaUrl) || canDownloadMedia;

        if (caption) {
          // Only reaches the flag when the page scrape above found no caption
          // at all and Apify's is the first one seen; otherwise step 0.5 has
          // already decided and this returns immediately.
          notePromisedList(caption, heldCount(), "apify-caption-precheck");
        }
        if (listPromised && canHearClip && !audioTried) {
          warn?.(
            { url, held: heldCount(), viaApifyMedia: Boolean(mediaUrl) },
            "processSocialLink: reading the clip's audio before anything else answers",
          );
          // Set before the attempt, not after it. extractMoviesFromAudioFile
          // deletes the file it was given, so step 2 below must not come
          // back for it whether this succeeded, found nothing, or threw —
          // it would await a resolved promise for a path that is gone and
          // report a download failure that never happened.
          audioTried = true;
          let audioMatched = 0;
          try {
            const { movies, list_title } = await timed("apify-audio-first", warn, async () =>
              audioDownload
                ? extractMoviesFromAudioFile(await audioDownload, buildAudioContext(caption))
                : mediaUrl
                  // The direct-media route, which does not involve yt-dlp:
                  // Apify has already got past the part Instagram refuses
                  // and handed over an mp4 on a CDN, and what is left is
                  // fetching a file. yt-dlp is a tool for pages, and its
                  // page-shaped defaults are what kept this step from ever
                  // running. See downloadAudioFromMediaUrl.
                  ? extractMoviesFromMediaUrl(mediaUrl, buildAudioContext(caption))
                  // No mp4 from Apify: the page is all there is, and only
                  // yt-dlp can try that — on Instagram it will be refused,
                  // which the log says plainly now.
                  : extractMoviesFromAudio(url, buildAudioContext(caption)));
            if (movies.length > 0) {
              const { matches, saved, listTitle } =
                await enrichAndSaveMatches(movies, warn, dryRun, clerkUserId, list_title, { sourceUrl: url, supportsTv });
              audioMatched = matches.length;
              warn?.(
                { url, matchCount: matches.length, held: heldCount(), titles: matches.map((m) => m.movie_title).slice(0, 12) },
                "processSocialLink: the clip's audio named films",
              );
              // settle ranks it: audioTried is already true, so it takes
              // this unless something longer is being held — a caption
              // that named two and a clip that names one are not the
              // same kind of wrong, and the longer answer is the list.
              const settled = settle(
                { source: "audio", text: null, matches, saved, listTitle },
                "apify-audio",
              );
              if (settled) return settled;
            }
            fellThrough(
              audioMatched,
              "processSocialLink: audio named no films — falling back to comments",
              "processSocialLink: the clip's audio named fewer than what is held — falling back to comments",
            );
          } catch (err) {
            // Not fatal, and not silent: this is a paid download and a
            // paid model call, and a failure here used to be invisible
            // because the comments below would quietly answer instead.
            // The reason goes in the MESSAGE, not only in a field. This
            // failed once in production and the report showed the line
            // with no `err` beside it, because the log viewer collapses
            // object fields — so the one fact needed to fix it was the
            // one thing not on screen.
            warn?.(
              { url, err, viaApifyMedia: Boolean(mediaUrl) },
              `processSocialLink: audio-first attempt failed — falling back to comments: ${(err as Error)?.message ?? String(err)}`,
            );
            noteIfRefusal(err);
          }
        }

        // 0.9b — the audience, only now that the caption has given
        // nothing, and the clip's own audio has had its turn if the
        // caption said there was a list to hear.
        const comments = commentsText(post);
        if (comments) {
          const { matches, saved, listTitle } = await timed("apify-comments-pipeline", warn, () =>
            runMoviePipeline(comments, warn, dryRun, clerkUserId, false, { sourceUrl: url, supportsTv }));
          if (matches.length > 0) {
            warn?.(
              { url, matchCount: matches.length, titles: matches.map((m) => m.movie_title).slice(0, 12) },
              "processSocialLink: Apify comments found films",
            );
            const settled = settle({ source: "caption", text: comments, matches, saved, listTitle }, "apify-comments");
            if (settled) return settled;
          }
          fellThrough(
            matches.length,
            "processSocialLink: Apify comments named no films — trying the cover frame",
            "processSocialLink: Apify comments' films are held — trying the cover frame",
          );
        }

        // 0.9c — the cover frame, from Apify's CDN URL rather than a page
        // this server cannot load.
        if (post.imageUrl) {
          // The caption and comments go WITH the frame, having found no
          // titles themselves. Not to identify anything — the picture
          // does that — but because they are the only thing that can
          // contradict it, and this is the step whose confident wrong
          // answers nothing downstream can catch. An AI trailer captioned
          // "this would be the best trailer ever" is recognised from its
          // imagery as Godzilla and resolves at TMDB perfectly well; the
          // comments saying it is AI-generated were fetched three lines
          // up and discarded.
          let coverMatched = 0;
          const image = await timed("apify-cover-image", warn, () =>
            extractMoviesFromImageUrl(post.imageUrl!, buildImageContext([caption, comments])));
          if (image && image.movies.length > 0) {
            const { matches, saved, listTitle } =
              await enrichAndSaveMatches(image.movies, warn, dryRun, clerkUserId, image.list_title, { sourceUrl: url, supportsTv });
            coverMatched = matches.length;
            if (matches.length > 0) {
              warn?.(
                { url, matchCount: matches.length, titles: matches.map((m) => m.movie_title).slice(0, 12) },
                "processSocialLink: Apify cover frame found films",
              );
              const settled = settle({ source: "image", text: null, matches, saved, listTitle }, "apify-cover");
              if (settled) return settled;
            }
          }
          fellThrough(
            coverMatched,
            "processSocialLink: Apify cover frame found no films",
            "processSocialLink: Apify cover frame's films are held",
          );
        }
      }
    } catch (err) {
      // An exhausted Apify plan and a broken actor both land here, and both
      // are worth saying out loud — this is a paid dependency whose silent
      // failure would look exactly like Instagram blocking us again.
      warn?.({ url, err }, "processSocialLink: Apify lookup failed — falling back");
    }
  } else if (isInstagram && !hasApifyToken()) {
    warn?.({ url }, "processSocialLink: Instagram and no APIFY_TOKEN — the direct routes above are all there is");
  }

  // The page preview image, deferred from step 0.75 — but only if Apify came
  // back with nothing at all. When it read the post, step 0.9c has already
  // read the same frame with the caption beside it, so this would be the
  // same picture a third time and judged with less. When it failed, an
  // exhausted plan or a broken actor has taken the caption, the comments,
  // the clip AND the cover frame away at once, and this scrape is the only
  // piece of the post left that Instagram will serve.
  if (apifyCoversInstagram && !apifyReadThePost) {
    warn?.(
      { url },
      "processSocialLink: Apify returned no post — falling back to the page preview image after all",
    );
    const settled = await tryPagePreviewImage();
    if (settled) return settled;
  }

  // ── Step 1: Gemini + Google Search grounding (skipped for Instagram/TikTok) ─
  // Gemini looks up what this URL is about and extracts film references.
  // Fallback for content the direct scrape above couldn't reach.
  //
  // Instagram is deliberately excluded: Google's index of Instagram is
  // unreliable (login walls keep most of it out), so this step is asking
  // Gemini to search for something it usually can't find — and when it
  // can't verify a match it has previously substituted plausible-sounding
  // content from the creator's other posts instead of reporting nothing
  // (see geminiUrlAnalyzer.ts's FOUND/NOT_FOUND guard). Gemini's job here is
  // to understand actual post content handed to it (caption text, or the
  // downloaded audio/video in steps 2-3 below), not to search the web for
  // the URL.
  //
  // TikTok is also excluded: its anti-bot checks routinely block the free
  // step-0.5 scrape from a cloud server IP, which used to send nearly every
  // TikTok link through this step — and this grounding call draws from a
  // separate, much stricter Google Search quota than Gemini's plain calls,
  // shared across every user and platform. Letting TikTok burn through it
  // starved platforms that actually need it (Twitter/X, Facebook, generic
  // sites) once the daily cap was hit. TikTok downloads reliably via
  // yt-dlp, so it goes straight to the audio/video steps below instead.
  if (!skipGrounding) {
    try {
      let groundingMatched = 0;
      const { movies: matches, list_title: listTitle } = await timed("gemini-url-grounding", warn, () =>
        analyzeUrlForFilms(url));
      warn?.({ url, matchCount: matches.length, matches }, "processSocialLink: Gemini URL analysis complete");

      if (matches.length > 0) {
        const { matches: enriched, saved, listTitle: enrichedListTitle } =
          await timed("enrich-and-save", warn, () =>
            enrichAndSaveMatches(matches, warn, dryRun, clerkUserId, listTitle, { sourceUrl: url, supportsTv }));
        discardAudioDownload();
        groundingMatched = enriched.length;
        const settled = settle(
          { source: "caption", text: null, matches: enriched, saved, listTitle: enrichedListTitle },
          "grounding",
        );
        if (settled) return settled;
      }

      fellThrough(
        groundingMatched,
        "processSocialLink: Gemini URL analysis returned no matches — falling back to audio",
        "processSocialLink: Gemini URL analysis' films are held — falling back to audio",
      );
    } catch (err) {
      warn?.({ url, err }, "processSocialLink: Gemini URL analysis failed — falling back to audio");
    }
  } else {
    warn?.({ url }, "processSocialLink: Instagram/TikTok URL — skipping Gemini search grounding, going straight to audio");
  }

  // ── Steps 2 and 3: the yt-dlp download routes ────────────────────────────
  // Both are skipped on Instagram without cookies, for the reason given
  // where canDownloadMedia is set: the download cannot succeed, and the
  // attempt is three timeouts standing between the user and the grounding
  // call below.
  if (canDownloadMedia) {
    // ── Step 2: yt-dlp audio fallback ──────────────────────────────────────
    // For private posts, very new content, or anything Gemini's search index
    // hasn't indexed yet — download the audio and analyse it directly. Only
    // catches films that are actually narrated aloud.
    // Already read above, when the caption promised a list. Its file is
    // gone and its answer was "nothing", so asking again would buy a
    // second download for the same silence — and routing that through
    // the catch below would log a download failure that never happened.
    if (audioTried) {
      warn?.({ url }, "processSocialLink: audio already read before the comments — straight to video");
    } else {
      try {
        audioTried = true;
        const { movies: audioMatches, list_title: audioListTitle } = await timed("audio-extraction", warn, async () =>
          // Reuse the head start when there is one; otherwise download now.
          audioDownload
            ? extractMoviesFromAudioFile(await audioDownload)
            : extractMoviesFromAudio(url));
        warn?.({ url, matchCount: audioMatches.length }, "processSocialLink: audio extraction complete");

        let step2Matched = 0;
        if (audioMatches.length > 0) {
          const { matches, saved, listTitle } =
            await enrichAndSaveMatches(audioMatches, warn, dryRun, clerkUserId, audioListTitle, { sourceUrl: url, supportsTv });
          step2Matched = matches.length;
          const settled = settle({ source: "audio", text: null, matches, saved, listTitle }, "audio");
          if (settled) return settled;
        }

        fellThrough(
          step2Matched,
          "processSocialLink: audio extraction returned no matches — falling back to video",
          "processSocialLink: the clip's audio named fewer than what is held — falling back to video",
        );
      } catch (err) {
        warn?.({ url, err }, "processSocialLink: audio extraction failed — falling back to video");
        noteIfRefusal(err);
      }
    }

    // ── Step 3: yt-dlp video fallback ──────────────────────────────────────
    // Catches silent "Top N" countdown posts where the list is shown as
    // on-screen text/graphics with no voiceover — audio-only (step 2) misses
    // these entirely. Slower and costlier, so it's the last resort.
    try {
      const { movies: videoMatches, list_title: videoListTitle } = await timed("video-extraction", warn, () =>
        extractMoviesFromVideo(url));
      warn?.({ url, matchCount: videoMatches.length }, "processSocialLink: video extraction complete");

      const { matches, saved, listTitle } =
        await enrichAndSaveMatches(videoMatches, warn, dryRun, clerkUserId, videoListTitle, { sourceUrl: url, supportsTv });
      const settled = settle({ source: "video", text: null, matches, saved, listTitle }, "video");
      if (settled) return settled;
    } catch (err) {
      warn?.({ url, err }, "processSocialLink: video extraction failed — no data available");
      noteIfRefusal(err);
    }
  }

  // ── Step 3.5: grounding as a last resort on the platforms that skip it ────
  // Instagram and TikTok skip Gemini's search grounding above, for good
  // reasons: Google's index of them is thin, and the grounding quota is
  // separate and much stricter. But those reasons are about *preferring*
  // other routes, not about grounding being worthless — and by this point
  // every other route has failed.
  //
  // Instagram in particular refuses media downloads from a cloud IP outright
  // ("Instagram sent an empty media response... use --cookies"), so a reel
  // whose caption names no films had nothing left to try at all. One
  // grounding call is a better last word than giving up.
  if (skipGrounding) {
    try {
      const { movies: matches, list_title: listTitle } = await timed("gemini-url-grounding-fallback", warn, () =>
        analyzeUrlForFilms(url));
      warn?.({ url, matchCount: matches.length }, "processSocialLink: last-resort grounding complete");
      if (matches.length > 0) {
        const { matches: enriched, saved, listTitle: enrichedListTitle } =
          await enrichAndSaveMatches(matches, warn, dryRun, clerkUserId, listTitle, { sourceUrl: url, supportsTv });
        const settled = settle(
          { source: "caption", text: null, matches: enriched, saved, listTitle: enrichedListTitle },
          "grounding",
        );
        if (settled) return settled;
      }
    } catch (err) {
      warn?.({ url, err }, "processSocialLink: last-resort grounding failed");
    }
  }

  // ── Step 4: nothing worked ────────────────────────────────────────────────
  // Nothing beat it, so the caption's thin answer stands. Two films is
  // a worse answer than ten and a far better one than none, which is
  // what holding it used to fall through to.
  const fallback = heldAnswer();
  if (fallback) {
    warn?.(
      { url, from: fallback.from, matchCount: fallback.count },
      "processSocialLink: nothing beat the held caption answer — returning it",
    );
    return fallback.result;
  }

  return { source: "none", text: null, matches: [], saved: [], listTitle: null };
}
