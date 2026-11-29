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
import { Platform, Alert, InteractionManager } from 'react-native';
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
   * Which share is being worked on. A share that has been given up on must
   * not be able to reopen the overlay if its request finally answers, so the
   * identifier is bumped and late outcomes are dropped.
   */
  const runIdRef = useRef(0);

  const clearTimers = useCallback(() => {
    if (deadlineRef.current !== null) {
      clearTimeout(deadlineRef.current);
      deadlineRef.current = null;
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

    /**
     * Everything that follows is work on the view tree, and none of it
     * happens in this commit.
     *
     * The crash this avoids is not a JavaScript error at all. It is a
     * native Fabric mounting failure that kills the process:
     *
     *   RetryableMountingLayerException: Unable to find viewState for tag N
     *     at SurfaceMountingManager.addViewAt
     *
     * A cold share used to do two things at once: replace the navigation
     * stack, and make a Modal visible. Both churn the view tree, a Modal
     * gets a surface of its own, and the mounting instructions for that
     * new surface can then name a view the navigation has already moved.
     * addViewAt cannot find it and the exception is fatal rather than
     * soft. It is an upstream race -- react-native #38743 and #55177 --
     * so it can only be kept out of, not fixed here.
     *
     * Only ever on a cold start, which is what made it look like a bug
     * about the share: a warm app has already built its tabs, so
     * router.replace is a cheap swap rather than the first mount of the
     * whole navigator, and there is nothing in flight to collide with.
     *
     * So the first frames are allowed to finish, then the navigation
     * happens, then the overlay appears a frame after that. Dedupe has
     * already run above, so a redelivered intent cannot start a second
     * one of these.
     */
    let fallback: ReturnType<typeof setTimeout> | null = null;
    let started = false;

    /** The request, the overlay and the deadline. One frame after the nav. */
    const begin = () => {
      setPendingKind(image ? 'image' : 'link');
      setIsPending(true);

      const run = (runIdRef.current += 1);
      clearTimers();

      /** Outcomes from a share already given up on are dropped. */
      const report = (outcome: Outcome) => {
        if (runIdRef.current !== run) return;
        settle(outcome);
      };

      const finish = (m: GeminiMovieMatch[], title: string | null, src: string | null) =>
        report({ ok: true, matches: m, listTitle: title, sourceUrl: src });

      const fail = (message: string) => report({ ok: false, message });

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
        if (typeof image.size === 'number' && image.size > MAX_SHARED_IMAGE_BYTES) {
          fail('That image is too large to read. Try a screenshot rather than a full-resolution photo.');
          return;
        }

        const mimeType = supportedMimeType(image.mimeType);
        if (!mimeType) {
          fail('Film Locker can read JPEG, PNG, WebP and HEIC images. That file is a different format.');
          return;
        }

        (async () => {
          const base64 = await new File(image.path).base64();
          return extractFromImageRef.current({
            data: { imageBase64: base64, mimeType, dryRun: true },
          });
        })()
          // No source for an image: a screenshot has no post to go back to.
          .then((data) => finish(data.matches ?? [], data.listTitle ?? null, null))
          .catch(() => fail("Film Locker couldn't read films from that image. Try sharing again."));
        return;
      }

      // Dry-run mode: identify films without saving to the DB.
      processLinkRef.current({ data: { url: url!, dryRun: true } })
        .then((data) => finish(data.matches ?? [], data.listTitle ?? null, url!))
        .catch(() => fail("Film Locker couldn't read this link. Try sharing again."));
    };

    /**
     * Navigate, then hand over to begin().
     *
     * Runs exactly once, whichever of the two triggers below gets here
     * first. Deferring work behind runAfterInteractions means trusting it
     * to be called, and an animation that never settles would otherwise
     * leave a share doing nothing at all, with nothing logged -- which is
     * this codebase's most reliable kind of bug. The timer is the floor
     * under that.
     */
    const go = () => {
      if (started || !mountedRef.current) return;
      started = true;

      // Sharing into the app should land on the Films tab, where the
      // in-app paste-link flow lives, rather than wherever the app
      // happened to be when the OS launched it.
      //
      // Still guarded as well as deferred: a throw here runs in a callback
      // with nothing above it to catch, and opening on the wrong tab is a
      // blemish where dying on launch is not.
      try {
        router.replace('/(tabs)/watchlist');
      } catch {
        // Wherever the app already was is perfectly usable -- the overlay
        // and sheet open over whatever is on screen.
      }

      // A frame later, so the navigation's mount work is committed before
      // a second surface is asked for.
      requestAnimationFrame(() => {
        if (mountedRef.current) begin();
      });
    };

    InteractionManager.runAfterInteractions(go);
    fallback = setTimeout(go, 1500);

    // Deliberately no cleanup cancelling those two.
    //
    // Cancelling on cleanup is the obvious thing and it is wrong here.
    // This effect's deps include `shareIntent`, a context value whose
    // identity can change while the share itself has not; the re-run
    // then stops at the dedupe above, having already cancelled the work
    // the previous run scheduled. The share would do nothing at all,
    // silently, which is a worse bug than the crash and much harder to
    // notice.
    //
    // Nothing leaks by leaving them. `go` runs once -- `started` sees to
    // that -- and checks mountedRef first, so after an unmount both
    // triggers are no-ops. The dedupe is what guarantees only one `go`
    // is ever scheduled per share, not the cleanup.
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
