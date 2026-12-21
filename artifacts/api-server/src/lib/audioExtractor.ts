/**
 * audioExtractor.ts
 *
 * Downloads the audio track of any yt-dlp-supported URL, then passes the
 * audio file directly to Gemini 2.5 Flash via the Files API for native
 * multimodal movie extraction — no text transcription step needed.
 *
 * Flow:
 *   1. yt-dlp  →  /tmp/film-locker-audio-<uuid>.mp3
 *   2. uploadAndAnalyzeMedia() (geminiMediaExtractor.ts) → GeminiExtractionResult
 *   3. Local temp file deleted in finally block
 *
 * Cheaper/faster than videoExtractor.ts but only sees narration, not
 * on-screen text — processSocialLink.ts tries this before falling back to
 * the full video.
 *
 * Only credential required: GEMINI_API_KEY.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import type { GeminiExtractionResult } from "./geminiParser";
import { uploadAndAnalyzeMedia } from "./geminiMediaExtractor";
import { ytDlpBin, ytDlpCookieArgs } from "./ytDlp";

const execFileAsync = promisify(execFile);

// ── Gemini client ─────────────────────────────────────────────────────────────

let _client: GoogleGenAI | null = null;

function getClient(): GoogleGenAI {
  const apiKey = process.env["GEMINI_API_KEY"];
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set");
  if (!_client) _client = new GoogleGenAI({ apiKey });
  return _client;
}

const AUDIO_PROMPT =
  "Listen to this audio track from a social media clip. " +
  "Extract every film and television series being discussed or referenced. " +
  "For each one, return its canonical title, the four-digit release year " +
  "(first air year for a series; empty string if unknown), a media_type of " +
  "'movie' or 'tv', and a confidence_score from 0.0 to 1.0 reflecting " +
  "how certain you are this is a real title and not a song, book, or " +
  "figure of speech. Exclude short films. " +
  "Never extract pornographic titles, whatever the source says — not as a match, not at a low confidence score. " +
  "If this is a 'Top N' or " +
  "countdown-style list, extract every title mentioned, not just the first few, " +
  "and set list_title to a short name for the list (e.g. 'Top 10 Horror Films of " +
  "All Time'); otherwise set list_title to null. " +
  "Format the result into the requested JSON schema.";

// ── yt-dlp helper ─────────────────────────────────────────────────────────────

/**
 * Download the audio track of `videoUrl` to a temp mp3 file.
 * Cleans up any partial output file if yt-dlp fails.
 */
async function downloadAudio(videoUrl: string): Promise<string> {
  const outPath = join(tmpdir(), `film-locker-audio-${randomUUID()}.mp3`);
  const bin = ytDlpBin();

  // Args are passed as an array — videoUrl is never interpolated into a shell
  // string, which eliminates command-injection risk entirely.
  const args = [
    "-x",
    "--audio-format", "mp3",
    // Lower VBR quality (0=best, 9=worst) than before — Gemini only needs
    // to make out speech, not reproduce it faithfully, so a smaller/faster
    // encode costs nothing in extraction accuracy while cutting encode and
    // upload time for this step.
    "--audio-quality", "7",
    // Mono at 16 kHz. Speech carries entirely below 8 kHz and there is no
    // second channel worth keeping in a phone-shot clip, so this is a
    // several-fold size reduction that costs nothing in what Gemini can
    // make out — and it shortens both the ffmpeg encode and the upload.
    "--postprocessor-args", "ffmpeg:-ac 1 -ar 16000",
    // Same guards the video path uses. Without them a link to a multi-hour
    // livestream VOD downloads at full rate until the timeout below fires,
    // and the only bound on how much of Railway's fixed disk allowance that
    // burns is how fast the network is — with concurrent requests each
    // getting their own temp file.
    // The "?" after the operator is load-bearing: it lets an item whose
    // duration is UNKNOWN through. Without it yt-dlp rejects anything the
    // extractor could not put a duration on — and a direct CDN mp4, which
    // is what Apify hands back for an Instagram reel, goes through the
    // generic extractor, which reports no duration at all. yt-dlp then
    // logs "does not pass filter (duration<600), skipping" and exits
    // ZERO, so the only sign of it was the missing output file below.
    // That is the whole reason the Instagram audio route never ran.
    //
    // On a page URL (YouTube, TikTok) the extractor does know the
    // duration, so the cap still rejects a multi-hour VOD exactly as
    // before — the "?" only changes the case where there is no duration
    // to compare, and there --max-filesize is the guard that holds.
    "--match-filter", "duration<?600",
    "--max-filesize", "50M",
    "--no-playlist",
    "--quiet",
    // Empty unless YT_DLP_COOKIES_FILE is set — see ytDlp.ts.
    ...ytDlpCookieArgs(),
    "-o", outPath,
    videoUrl,
  ];

  try {
    await execFileAsync(bin, args, { timeout: 120_000 });
  } catch (err) {
    // Clean up any partial file yt-dlp may have written before failing
    try { unlinkSync(outPath); } catch { /* may not exist, ignore */ }
    throw new Error(`yt-dlp failed for ${videoUrl}: ${(err as Error).message}`);
  }

  if (!existsSync(outPath)) {
    // Exit zero and no file means yt-dlp declined the item rather than
    // failing at it — overwhelmingly --match-filter or --max-filesize,
    // both of which it reports and then exits cleanly. Say so: the bare
    // "produced no output file" named a temp path and nothing else, and
    // cost a debugging round on a reel whose audio never got read.
    throw new Error(
      `yt-dlp produced no audio for ${videoUrl} — exited cleanly, so it declined the item ` +
        `(--match-filter duration, or --max-filesize) rather than failing to fetch it`,
    );
  }

  return outPath;
}

// ── Main export ───────────────────────────────────────────────────────────────

/**
 * Start the download without analysing anything yet.
 *
 * Exposed so callers can begin fetching while they are still trying the
 * cheaper text-based routes: on the platforms that skip search grounding the
 * download is very often needed in the end, and it is the slowest single
 * step in the pipeline. Downloading costs bandwidth and a temp file, not
 * Gemini quota, so starting one that turns out to be unnecessary is cheap —
 * whereas waiting until the text routes have failed makes the user wait for
 * the whole download afterwards.
 *
 * The caller owns the returned path and must delete it.
 */
export function startAudioDownload(videoUrl: string): Promise<string> {
  return downloadAudio(videoUrl);
}

/**
 * Analyse an already-downloaded audio file. Deletes the local file when done.
 */
export async function extractMoviesFromAudioFile(
  audioPath: string,
  /**
   * What the post says about itself, when the caller has it. See
   * buildAudioContext in captionPromise.ts — it is for the SHAPE of the
   * post, never for titles.
   */
  context?: string
): Promise<GeminiExtractionResult> {
  const ai = getClient();
  try {
    return await uploadAndAnalyzeMedia(
      ai,
      audioPath,
      "audio/mpeg",
      context ? `${AUDIO_PROMPT}\n\n${context}` : AUDIO_PROMPT,
      "social-clip-audio"
    );
  } finally {
    try { unlinkSync(audioPath); } catch { /* ignore */ }
  }
}

// ── The direct-media route: no yt-dlp at all ─────────────────────────────────

/** How much of a clip we will pull down before giving up on it. */
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
/** Long enough for a slow CDN, short enough to leave the request a budget. */
const MEDIA_FETCH_TIMEOUT_MS = 20_000;
const FFMPEG_TIMEOUT_MS = 60_000;

function ffmpegBin(): string {
  return process.env["FFMPEG_PATH"] ?? "ffmpeg";
}

/**
 * Pull the audio out of a DIRECT media URL — an mp4 sitting on a CDN, which
 * is what Apify hands back for an Instagram reel.
 *
 * Deliberately NOT yt-dlp. yt-dlp is a tool for pages: it asks an extractor
 * about a video, applies filters written in terms of a video's metadata, and
 * only then downloads. Pointed at a bare file it falls to the generic
 * extractor, which knows nothing about it — and the duration filter then
 * REJECTED it and exited zero, which is how the Instagram audio route came
 * to never run while looking like it had been tried. None of that machinery
 * is wanted here: Apify has already done the part Instagram would refuse,
 * and what is left is "fetch a file, keep the audio".
 *
 * So: fetch the bytes, hand them to ffmpeg. No extractor, no filters, no
 * cookies, no 40MB Python binary to boot (measured at ~1.9s against ~0.3s
 * for this path on a 60-second, 6.7MB clip).
 *
 * ffmpeg is NOT given the URL directly, though it can read HTTP. Doing that
 * makes it seek inside a remote file, which needs the CDN to honour range
 * requests AND the mp4 to carry its index at the front. Both are usually
 * true of Instagram and neither is guaranteed, and a route that fails only
 * on the posts whose index is at the end is the kind of thing this pipeline
 * has already lost two days to. Fetching whole costs a temp file.
 *
 * The caller owns the returned path and must delete it.
 */
export async function downloadAudioFromMediaUrl(mediaUrl: string): Promise<string> {
  // The URL comes from Apify rather than the user, but this process can read
  // the filesystem and ffmpeg will happily open file:// — so the check is
  // here regardless of how trustworthy today's caller is.
  let parsed: URL;
  try {
    parsed = new URL(mediaUrl);
  } catch {
    throw new Error("media URL is not a URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`media URL is not http(s): ${parsed.protocol}`);
  }

  const mediaPath = join(tmpdir(), `film-locker-media-${randomUUID()}`);
  const outPath = join(tmpdir(), `film-locker-audio-${randomUUID()}.mp3`);

  try {
    const res = await fetch(mediaUrl, {
      signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS),
      redirect: "follow",
    });
    if (!res.ok) throw new Error(`CDN returned ${res.status} ${res.statusText}`);
    if (!res.body) throw new Error("CDN returned no body");

    // Content-Length first where there is one, so an oversized clip costs a
    // header rather than fifty megabytes.
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_MEDIA_BYTES) {
      throw new Error(`clip is ${Math.round(declared / 1e6)}MB, over the ${MAX_MEDIA_BYTES / 1e6}MB cap`);
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength;
      // And again as it arrives, because a chunked response declares nothing.
      if (total > MAX_MEDIA_BYTES) {
        throw new Error(`clip exceeded the ${MAX_MEDIA_BYTES / 1e6}MB cap while downloading`);
      }
      chunks.push(Buffer.from(chunk));
    }
    writeFileSync(mediaPath, Buffer.concat(chunks));

    // Mono 16 kHz, same as the yt-dlp path: speech lives below 8 kHz and
    // there is no second channel worth keeping in a phone-shot clip, so
    // this is several times smaller to upload at no cost to what Gemini
    // can make out. Args as an array — never a shell string.
    await execFileAsync(
      ffmpegBin(),
      [
        "-nostdin",
        "-loglevel", "error",
        "-i", mediaPath,
        "-vn",
        "-ac", "1",
        "-ar", "16000",
        "-c:a", "libmp3lame",
        "-q:a", "7",
        "-y",
        outPath,
      ],
      { timeout: FFMPEG_TIMEOUT_MS },
    );

    if (!existsSync(outPath)) {
      throw new Error("ffmpeg wrote no audio file");
    }
    return outPath;
  } catch (err) {
    // A clip with no audio track at all is an ordinary thing to be handed —
    // a silent "Top 10" countdown whose list is on-screen text — and it is
    // the VIDEO route's cue, not a fault. ffmpeg exits non-zero with
    // "Output file does not contain any stream", which is forty lines of
    // command line in a log if it is passed through raw.
    if (/does not contain any stream/.test((err as Error).message ?? "")) {
      try { unlinkSync(outPath); } catch { /* may not exist */ }
      throw new Error(`the clip at ${parsed.host} has no audio track — nothing is spoken in it`);
    }
    try { unlinkSync(outPath); } catch { /* may not exist */ }
    throw new Error(`could not read audio from ${parsed.host}: ${(err as Error).message}`);
  } finally {
    // The video is of no further use either way; only the mp3 is returned.
    try { unlinkSync(mediaPath); } catch { /* may not exist */ }
  }
}

/**
 * Read the films named aloud in a clip at a direct media URL.
 *
 * The Instagram path: Apify names the mp4, this reads it.
 */
export async function extractMoviesFromMediaUrl(
  mediaUrl: string,
  context?: string
): Promise<GeminiExtractionResult> {
  return extractMoviesFromAudioFile(await downloadAudioFromMediaUrl(mediaUrl), context);
}

/**
 * Download the audio from `videoUrl` and use Gemini 2.5 Flash's native
 * multimodal understanding to extract movie references directly from the audio.
 *
 * Always cleans up both the local temp file and the Gemini-hosted file.
 */
export async function extractMoviesFromAudio(
  videoUrl: string,
  context?: string
): Promise<GeminiExtractionResult> {
  return extractMoviesFromAudioFile(await downloadAudio(videoUrl), context);
}
