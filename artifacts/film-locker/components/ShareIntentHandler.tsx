/**
 * ShareIntentHandler — Android and iOS.
 *
 * Mounted at the root layout, inside <ShareIntentProvider> (see _layout.tsx).
 * Listens for incoming share intents, calls the API in dry-run mode (no DB
 * write) to identify the film, then shows ShareFilmSheet for user
 * confirmation.
 *
 * The two platforms deliver the same thing by different routes: Android via
 * an intent filter on the main activity, iOS via a share extension (a second
 * bundle, declared by the expo-share-intent config plugin, which hands the
 * URL over through a shared app group). Everything from `shareIntent` onwards
 * is identical, so this component is deliberately not platform-branched —
 * the differences live entirely in app.json.
 *
 * Uses expo-share-intent rather than react-native-receive-sharing-intent —
 * the latter relies on the legacy NativeModules bridge, which crashes with
 * "Film Locker couldn't read the shared content" under the New Architecture
 * (required here by react-native-reanimated 4.x). expo-share-intent is built
 * on the modern Expo Modules API, which supports both architectures.
 */
import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Platform, Alert } from 'react-native';
import { useShareIntentContext } from 'expo-share-intent';
import { useRouter, useRootNavigationState } from 'expo-router';
import { useAuth } from '@clerk/expo';
import { File } from 'expo-file-system';
import {
  useProcessSocialLink,
  useExtractFromImage,
  ExtractFromImageBodyMimeType,
  type GeminiMovieMatch,
} from '@workspace/api-client-react';
import { ShareFilmSheet } from '@/components/ShareFilmSheet';
import { IdentifyingOverlay } from '@/components/IdentifyingOverlay';

/**
 * The longest identification is given before the overlay gives up on it.
 *
 * Nothing between here and the server imposes one: there is no timeout on the
 * fetch, React Query does not add one to a mutation, and the platforms differ
 * on whether a stalled socket is ever abandoned. A request that never comes
 * back therefore leaves this modal up for good. Generous, because the
 * pipeline legitimately takes several seconds, but finite.
 */
const IDENTIFY_DEADLINE_MS = 45_000;

/**
 * How long a COLD share waits before anything is mounted over the app.
 *
 * The first attempt at this used InteractionManager.runAfterInteractions,
 * on the reasoning that it waits for the app to be busy doing nothing.
 * It does not. Reading RN 0.81's implementation: the task is scheduled
 * with setImmediate and runs as soon as `_interactionSet` is empty --
 * and on a cold start nothing has registered an interaction handle yet,
 * because handles come from things like navigation transitions that have
 * not started. So it fired on the next tick and deferred nothing. The
 * build shipped with it still crashed, which is what sent me to the
 * source.
 *
 * This is a plain delay because the thing being waited for -- Fabric
 * finishing the first mount of the whole navigator -- publishes no
 * signal to wait on. It costs nothing: the identification request is
 * already in flight by then (see the effect), so this delays only the
 * overlay, against a pipeline that takes several seconds. If the answer
 * arrives first the overlay is skipped entirely.
 */
const COLD_SETTLE_MS = 600;

/** What identification produced, once it is done either way. */
type Outcome =
  | { ok: true; matches: GeminiMovieMatch[]; listTitle: string | null; sourceUrl: string | null }
  | { ok: false; message: string };

/**
 * Narrow a shared file's reported type to one the extractor accepts.
 *
 * The share extension passes on whatever the sending app declared, which is
 * a free string and occasionally carries parameters ("image/jpeg; charset=…")
 * or odd casing. Anything outside the accepted set is rejected here, with a
 * message, rather than cast and refused by the server — a GIF or a PDF
 * shared by mistake should say what happened.
 */
function supportedMimeType(reported: string | undefined): ExtractFromImageBodyMimeType | null {
  const base = reported?.split(';')[0]?.trim().toLowerCase();
  if (!base) return null;
  return base in ExtractFromImageBodyMimeType ? (base as ExtractFromImageBodyMimeType) : null;
}

export function ShareIntentHandler() {
  const router = useRouter();
  /**
   * Whether the navigator exists yet.
   *
   * A share into a COLD app delivers its intent on the root layout's first
   * render, which can be before expo-router has mounted anything to
   * navigate within — and router.replace() then throws "Attempted to
   * navigate before mounting the Root Layout component", uncaught, from
   * inside an effect. That is the crash: the app opens, dies, and only
   * ever when it was not already running, because a warm app always has a
   * navigator by the time the intent arrives.
   *
   * `key` is undefined until the navigation state exists. The intent is
   * not lost in the meantime — expo-share-intent holds it, and this
   * effect re-runs when the key appears.
   */
  const rootNavigationState = useRootNavigationState();
  const navigatorReady = Boolean(rootNavigationState?.key);

  /**
   * And whether Clerk has settled.
   *
   * The request needs a bearer token, and on a cold start Clerk is still
   * restoring the session when the intent lands. Firing before it has
   * finished sends an unauthenticated request that comes back 401, which
   * the user reads as "Film Locker could not read this link" — the link
   * was fine; the app simply asked before it was ready.
   */
  const { isLoaded: authLoaded } = useAuth();
  const { mutateAsync: processLink } = useProcessSocialLink();
  const { mutateAsync: extractFromImage } = useExtractFromImage();
  const { hasShareIntent, shareIntent, resetShareIntent, error } = useShareIntentContext();

  // Held in refs so the effect below doesn't need them as dependencies (it
  // would otherwise re-fire on every render).
  const processLinkRef = useRef(processLink);
  useEffect(() => { processLinkRef.current = processLink; }, [processLink]);
  const extractFromImageRef = useRef(extractFromImage);
  useEffect(() => { extractFromImageRef.current = extractFromImage; }, [extractFromImage]);

  const [isPending, setIsPending] = useState(false);
  /** Which kind of share is being worked on, so the overlay can say so. */
  const [pendingKind, setPendingKind] = useState<'link' | 'image'>('link');

  const [matches, setMatches] = useState<GeminiMovieMatch[]>([]);
  const [listTitle, setListTitle] = useState<string | null>(null);
  /**
   * The link that was shared, kept so whatever the sheet saves can record
   * where it came from.
   *
   * Identification runs in dry-run mode — it names films without writing
   * any — so the save happens later, from the sheet, through the ordinary
   * add endpoints. Those know nothing about the share unless it is carried
   * to them, which is why a shared film had no "original post" to show.
   *
   * Null for a shared IMAGE: a screenshot has no address to go back to.
   */
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [showSheet, setShowSheet] = useState(false);

  // Track the last handled URL so we don't re-process on AppState resume.
  const handledRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  const deadlineRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Whether the share was already waiting when this mounted.
   *
   * useRef keeps its first argument from the first render only, so this
   * is the value hasShareIntent had when the component appeared. A COLD
   * share is already there -- the OS launched the app for it -- while a
   * warm one arrives later, into an app that has been running. The two
   * need different treatment and nothing else distinguishes them.
   */
  const wasColdShare = useRef(hasShareIntent);

  /**
   * Which share is being worked on. A share that has been given up on must
   * not be able to reopen the overlay if its request finally answers, so the
   * identifier is bumped and late outcomes are dropped.
   */
  const runIdRef = useRef(0);

  /** The delayed overlay, cancelled if the answer beats it. */
  const overlayRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = useCallback(() => {
    if (deadlineRef.current !== null) {
      clearTimeout(deadlineRef.current);
      deadlineRef.current = null;
    }
    if (overlayRef.current !== null) {
      clearTimeout(overlayRef.current);
      overlayRef.current = null;
    }
  }, []);

  /** Act on the outcome and tear the overlay down. */
  const apply = useCallback((outcome: Outcome) => {
    if (!mountedRef.current) return;
    setIsPending(false);

    if (outcome.ok) {
      setMatches(outcome.matches);
      setListTitle(outcome.listTitle);
      setSourceUrl(outcome.sourceUrl);
      setShowSheet(true);
    } else {
      Alert.alert('Could not identify film', outcome.message, [{ text: 'OK' }]);
      handledRef.current = null;
    }
  }, []);

  /**
   * Identification is done, so act on it at once.
   *
   * This used to be a negotiation with the popcorn game, which held the
   * outcome back until a throw finished. Nothing is held back now: a fact on
   * screen can be cut off mid-sentence without costing the reader anything,
   * which is the main reason it is a better way to fill the wait than a game
   * was.
   */
  const settle = useCallback(
    (outcome: Outcome) => {
      clearTimers();
      apply(outcome);
    },
    [apply, clearTimers]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!hasShareIntent) return;
    // Wait, rather than fail. Both of these arrive within a moment of a
    // cold launch, and the intent is still here when they do.
    if (!navigatorReady || !authLoaded) return;

    // `hasShareIntent` and `shareIntent` come from the same context and
    // are supposed to agree, but this effect runs on the first render
    // after a cold launch — the one moment they could not — and reading
    // `.files` off a null would throw where nothing can catch it. React
    // does not catch a throw from inside an effect; an error boundary
    // only sees render errors. So it would not be an error message, it
    // would be the app dying on launch.
    if (!shareIntent) return;

    // An image takes precedence over any text that came with it: someone
    // sharing a screenshot is sharing the picture, and the accompanying text
    // on a screenshot share is usually a filename.
    const image = shareIntent.files?.find((f) => f.mimeType?.startsWith('image/')) ?? null;

    // Prefer the extracted URL over raw shared text.
    const url = shareIntent.webUrl ?? shareIntent.text ?? null;

    const key = image?.path ?? url;
    if (!key) return;

    // Deduplicate — the same intent can resurface on AppState resume.
    if (handledRef.current === key) return;
    handledRef.current = key;

    const cold = wasColdShare.current;

    const run = (runIdRef.current += 1);
    clearTimers();

    /** Set as soon as there is an answer, so the overlay is not then shown. */
    let answered = false;

    /** Outcomes from a share already given up on are dropped. */
    const report = (outcome: Outcome) => {
      if (runIdRef.current !== run) return;
      answered = true;
      settle(outcome);
    };

    const finish = (m: GeminiMovieMatch[], title: string | null, src: string | null) =>
      report({ ok: true, matches: m, listTitle: title, sourceUrl: src });

    const fail = (message: string) => report({ ok: false, message });

    /**
     * The request goes out NOW, because it touches no views at all.
     *
     * This is the reordering that makes the rest free. What crashes is
     * mounting things, not asking the server a question, so the question
     * is asked immediately and only the mounting waits.
     */
    deadlineRef.current = setTimeout(() => {
      fail('That is taking longer than it should. Check your connection and share it again.');
      // The request is still out there and cannot be called off from here,
      // so this run is retired instead: whatever it returns is stale.
      runIdRef.current += 1;
    }, IDENTIFY_DEADLINE_MS);

    if (image) {
      // The extension hands over a path, not the bytes, so this reads the
      // file itself -- unlike the in-app picker, which returns base64
      // directly. Guarded on size because base64 inflates a file by about
      // a third and the server refuses anything beyond its own ceiling: a
      // screenshot is a megabyte or two, but a full-resolution photo from
      // a library can be far more, and "too large" is a better answer
      // than a failed upload.
      const MAX_SHARED_IMAGE_BYTES = 10 * 1024 * 1024;
      const mimeType = supportedMimeType(image.mimeType);

      if (typeof image.size === 'number' && image.size > MAX_SHARED_IMAGE_BYTES) {
        fail('That image is too large to read. Try a screenshot rather than a full-resolution photo.');
      } else if (!mimeType) {
        fail('Film Locker can read JPEG, PNG, WebP and HEIC images. That file is a different format.');
      } else {
        (async () => {
          const base64 = await new File(image.path).base64();
          return extractFromImageRef.current({
            data: { imageBase64: base64, mimeType, dryRun: true },
          });
        })()
          // No source for an image: a screenshot has no post to go back to.
          .then((data) => finish(data.matches ?? [], data.listTitle ?? null, null))
          .catch(() => fail("Film Locker couldn't read films from that image. Try sharing again."));
      }
    } else {
      // Dry-run mode: identify films without saving to the DB.
      processLinkRef.current({ data: { url: url!, dryRun: true } })
        .then((data) => finish(data.matches ?? [], data.listTitle ?? null, url!))
        .catch(() => fail("Film Locker couldn't read this link. Try sharing again."));
    }

    /**
     * No navigation on a cold share. This is the actual fix.
     *
     * The crash is a native Fabric mount failure:
     *
     *   RetryableMountingLayerException: Unable to find viewState for tag N
     *     at SurfaceMountingManager.addViewAt
     *
     * It needs two things happening to the view tree at once. Replacing
     * the navigation stack was one of them, and on a cold start it is the
     * expensive one -- the tabs are being mounted for the very first time,
     * so `replace` is not a swap between built screens but a rebuild of
     * the lot. Deferring it was not enough (see COLD_SETTLE_MS), so it is
     * simply not done.
     *
     * Nothing is lost that matters. The point of going to the Films tab
     * was to land somewhere sensible after a share, and on a cold start
     * the app has just opened on Home -- which is sensible. The overlay
     * and the sheet open over whatever is on screen either way; the file
     * already said as much where it caught the throw from this call.
     *
     * A warm share still navigates, because there the tabs exist, the
     * replace is cheap, and the app could be on any screen at all when
     * the share arrives.
     */
    if (!cold) {
      try {
        router.replace('/(tabs)/watchlist');
      } catch {
        // Wherever the app already was is perfectly usable.
      }
    }

    /**
     * And the overlay waits, on a cold start, for the first mount to be
     * over -- or never appears, if the answer arrives first.
     */
    const showOverlay = () => {
      if (runIdRef.current !== run || answered || !mountedRef.current) return;
      setPendingKind(image ? 'image' : 'link');
      setIsPending(true);
    };

    if (cold) {
      overlayRef.current = setTimeout(showOverlay, COLD_SETTLE_MS);
    } else {
      showOverlay();
    }

    // Deliberately no cleanup cancelling that timer.
    //
    // This effect depends on `shareIntent`, a context value whose identity
    // can change while the share itself has not, and the re-run stops at
    // the dedupe above -- so cancelling here would leave a share with no
    // overlay at all, silently, which is the kind of bug this codebase
    // keeps producing. showOverlay checks the run id, the answer and the
    // mount before it does anything, so an orphaned timer is a no-op.
  }, [hasShareIntent, shareIntent, navigatorReady, authLoaded]);

  // Receiving the intent failed at the native level — show an error so the
  // user knows something went wrong rather than a silent blank screen.
  useEffect(() => {
    if (!error) return;
    Alert.alert('Share error', "Film Locker couldn't read the shared content.", [{ text: 'OK' }]);
  }, [error]);

  const handleClose = useCallback(() => {
    clearTimers();
    setShowSheet(false);
    setMatches([]);
    setListTitle(null);
    handledRef.current = null;
    resetShareIntent();
  }, [resetShareIntent, clearTimers]);

  // There is no share sheet on the web build — the paste-a-link flow on the
  // Watchlist tab covers it there — so render nothing rather than mounting
  // two permanently-invisible modals.
  if (Platform.OS === 'web') return null;

  return (
    <>
      <IdentifyingOverlay
        visible={isPending}
        subtitle={
          pendingKind === 'image'
            ? 'Gemini is reading the shared image'
            : 'Gemini is reading the shared link'
        }
      />

      {/* Film confirmation sheet */}
      <ShareFilmSheet
        visible={showSheet}
        matches={matches}
        listTitle={listTitle}
        sourceUrl={sourceUrl}
        onClose={handleClose}
      />
    </>
  );
}
