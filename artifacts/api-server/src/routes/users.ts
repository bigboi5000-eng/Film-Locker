import { Router, type IRouter } from "express";
import { clerkClient } from "@clerk/express";
import { eq, or, and, ilike, count, desc, sql, inArray } from "drizzle-orm";
import {
  db,
  usersTable,
  moviesTable,
  followsTable,
  filmNotificationsTable,
  conversationMessagesTable,
  filmCommentsTable,
  filmCommunityRatingsTable,
  playlistsTable,
  playlistItemsTable,
  playlistFollowsTable,
  playlistCollaboratorsTable,
  feedbackTable,
  blocksTable,
  reportsTable,
} from "@workspace/db";
import { UpdatePushTokenBody, ListMoviesResponse } from "@workspace/api-zod";
import { requireAuth, type AuthedRequest } from "../middlewares/requireAuth";
import { moderateText } from "../lib/moderateText";
import { isBlockedEitherWay } from "../lib/blocks";
import { resolveFilmCards, filmCardKey, type FilmCard } from "../lib/filmCards";
import { deleteUserData } from "../lib/deleteUserData";
import { generateUsername } from "../lib/generateUsername";
import { z } from "zod";

const router: IRouter = Router();

const SyncUserBody = z.object({
  email: z.string().email(),
  avatarUrl: z.string().optional().nullable(),
  username: z.string().optional().nullable(),
});

const UpdateMeBody = z.object({
  username: z.string().min(2).max(30).optional(),
  displayInitials: z.string().max(5).nullable().optional(),
  isPrivate: z.boolean().optional(),
});

// ── POST /users/sync ──────────────────────────────────────────────────────────
// JIT-provision the authenticated user's row in the users table.
// Called on every sign-in; idempotent — safe to call multiple times.

router.post("/users/sync", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;
  const parsed = SyncUserBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "email is required" });
    return;
  }

  const { email, avatarUrl } = parsed.data;

  /**
   * The username Clerk supplies, kept only if it passes.
   *
   * This is the other way a name reaches the app, and the one nobody
   * types into Film Locker: it is whatever the account was created with
   * at Clerk, sent on first sign-in. The upsert below writes it on INSERT
   * only, so this matters exactly once per account -- but once is enough
   * for a name that then appears beside every comment it ever posts.
   *
   * A refusal here does NOT fail the request, which is the difference
   * between this and every other call site. Sign-in must not break over a
   * name: there is already a fallback that invents a clean one a few
   * lines down, and falling into it is a strictly better outcome than a
   * user who cannot get in. Same for the check being unavailable -- an
   * unusable name is dropped rather than trusted.
   */
  let username = parsed.data.username ?? null;
  if (username && username.trim()) {
    try {
      const verdict = await moderateText(username, "name");
      if (!verdict.allowed) {
        req.log.warn({ reason: verdict.reason }, "sync: refused the supplied username");
        username = null;
      }
    } catch (err) {
      req.log.error({ err }, "sync: could not check the username — generating one instead");
      username = null;
    }
  }

  const [row] = await db
    .insert(usersTable)
    .values({
      clerkId: clerkUserId,
      email,
      avatarUrl: avatarUrl ?? null,
      username: username ?? null,
    })
    .onConflictDoUpdate({
      target: usersTable.clerkId,
      set: {
        email,
        // Only overwrite avatarUrl if provided
        ...(avatarUrl !== undefined ? { avatarUrl } : {}),
      },
    })
    .returning();

  // Nobody gets to stay nameless. An account with no username displayed as
  // "Unnamed user" beside its own comments, which is posting anonymously —
  // the thing guideline 1.2 rejected the app over. Filling it in here rather
  // than demanding it through a form means the account is attributable from
  // its first action, with nothing to skip or dismiss. The user can change
  // it in Profile; they cannot end up without one.
  //
  // Best-effort on purpose: a failure to find a free name must not break
  // sign-in, and the next sync will try again.
  let finalRow = row;
  if (!finalRow.username) {
    const generated = await generateUsername(email);
    if (generated) {
      try {
        const [updated] = await db
          .update(usersTable)
          .set({ username: generated })
          .where(eq(usersTable.clerkId, clerkUserId))
          .returning();
        if (updated) finalRow = updated;
      } catch (err) {
        // Lost a race for the same name. Harmless — next sync picks another.
        req.log.warn({ err, generated }, "sync: generated username was taken");
      }
    }
  }

  res.json({
    clerkId: finalRow.clerkId,
    email: finalRow.email,
    username: finalRow.username,
    displayInitials: finalRow.displayInitials,
    isPrivate: finalRow.isPrivate,
    avatarUrl: finalRow.avatarUrl,
  });
});

// ── GET /users/me ─────────────────────────────────────────────────────────────

router.get("/users/me", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;

  const [row] = await db
    .select({
      clerkId: usersTable.clerkId,
      email: usersTable.email,
      username: usersTable.username,
      displayInitials: usersTable.displayInitials,
      isPrivate: usersTable.isPrivate,
      avatarUrl: usersTable.avatarUrl,
      notifyRecommendations: usersTable.notifyRecommendations,
      notifyMessages: usersTable.notifyMessages,
      notifyPals: usersTable.notifyPals,
    })
    .from(usersTable)
    .where(eq(usersTable.clerkId, clerkUserId));

  if (!row) {
    res.status(404).json({ error: "User profile not found. Please sync first." });
    return;
  }

  res.json(row);
});

/**
 * Postgres reports a violated unique constraint as SQLSTATE 23505. Drizzle
 * passes the driver's error through, so the code is read off the error rather
 * than matched against its message, which is not stable.
 */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";
}

// ── PUT /users/me ─────────────────────────────────────────────────────────────

router.put("/users/me", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;
  const parsed = UpdateMeBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  /**
   * A username and initials are shown beside everything the account does
   * -- comments, recommendations, playlists, the people list -- so they
   * reach further than any comment and were going unchecked.
   *
   * Both in one call. Checked only when actually being changed, so
   * toggling the private switch does not spend a Gemini call re-reading a
   * name that has been there for months.
   *
   * Refused rather than stored when the check cannot run, as everywhere
   * else. This is a deliberate edit the person can repeat, so telling
   * them to try again costs them a moment; the alternative is an unfiltered
   * name on every screen they appear on.
   */
  const naming = [parsed.data.username, parsed.data.displayInitials]
    .filter((v): v is string => Boolean(v && v.trim()));
  if (naming.length > 0) {
    try {
      const verdict = await moderateText(naming.join("\n"), "name");
      if (!verdict.allowed) {
        res.status(422).json({ error: verdict.reason });
        return;
      }
    } catch (err) {
      req.log.error({ err }, "name moderation failed — refusing the change");
      res.status(503).json({ error: "We couldn't check that just now. Please try again." });
      return;
    }
  }

  // Usernames are unique, and case-insensitively so. Without this catch a
  // clash surfaced as an unhandled Postgres error and a 500 with no
  // explanation — the one failure here a user can actually do something
  // about, reported as though the server had broken.
  let row;
  try {
    [row] = await db
      .update(usersTable)
      .set(parsed.data)
      .where(eq(usersTable.clerkId, clerkUserId))
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) {
      res.status(409).json({ error: "That username is already taken." });
      return;
    }
    throw err;
  }

  if (!row) {
    res.status(404).json({ error: "User not found." });
    return;
  }

  res.json({
    clerkId: row.clerkId,
    email: row.email,
    username: row.username,
    displayInitials: row.displayInitials,
    isPrivate: row.isPrivate,
    avatarUrl: row.avatarUrl,
    notifyRecommendations: row.notifyRecommendations,
    notifyMessages: row.notifyMessages,
    notifyPals: row.notifyPals,
  });
});

// ── DELETE /users/me ───────────────────────────────────────────────────────────
// Permanently deletes every row this app holds for the user — their locker,
// comments, ratings, notifications, messages, follows (both directions),
// playlists (playlist_items cascade via FK), and feedback — before the
// client deletes the Clerk identity itself. Deliberately does not touch
// Clerk; called from the app just before clerkUser.delete() so the two
// stay in sync for the one deletion path the app actually exposes.

// ── GET /users/me/export ──────────────────────────────────────────────────────
/**
 * A copy of everything this app holds for the user, to take away.
 *
 * Mirrors deleteUserData's list on purpose. Anything that can be
 * destroyed and not exported is something somebody loses without having
 * been given the chance to keep it, and the two lists drifting apart is
 * how that happens quietly — so they are written against the same tables
 * and should be changed together.
 *
 * Left out deliberately: other people's rows. Messages are a conversation
 * rather than a possession, and exporting somebody else's words because
 * they were addressed to you hands one person a transcript of another's
 * without their say. Deletion removes your side of those; the export
 * covers what is yours alone. Clerk holds the email, any name the sign-in
 * provider passed and the session history, and exports those itself.
 */
router.get("/users/me/export", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;

  const [account] = await db
    .select({
      username: usersTable.username,
      displayInitials: usersTable.displayInitials,
      email: usersTable.email,
      isPrivate: usersTable.isPrivate,
      joinedAt: usersTable.createdAt,
    })
    .from(usersTable)
    .where(eq(usersTable.clerkId, clerkUserId));

  if (!account) {
    res.status(404).json({ error: "User profile not found." });
    return;
  }

  const [films, ownPlaylists, collaborations, comments, communityRatings, following, followers] =
    await Promise.all([
      db
        .select({
          tmdbId: moviesTable.tmdbId,
          mediaType: moviesTable.mediaType,
          title: moviesTable.title,
          releaseYear: moviesTable.releaseYear,
          isWatched: moviesTable.isWatched,
          rating: moviesTable.rating,
          director: moviesTable.director,
          runtime: moviesTable.runtime,
          genres: moviesTable.genres,
          // Where it came from, which is the user's own and is the one
          // field the privacy policy singles out as kept.
          sourceUrl: moviesTable.sourceUrl,
          watchedAt: moviesTable.watchedAt,
          addedAt: moviesTable.addedAt,
        })
        .from(moviesTable)
        .where(eq(moviesTable.clerkUserId, clerkUserId))
        .orderBy(desc(moviesTable.addedAt)),
      db
        .select({
          id: playlistsTable.id,
          name: playlistsTable.name,
          isPublic: playlistsTable.isPublic,
          createdAt: playlistsTable.createdAt,
        })
        .from(playlistsTable)
        .where(eq(playlistsTable.userId, clerkUserId)),
      // Seats on other people's lists. The seat is this account's; the
      // list is not, so its films are not here — they are in the owner's
      // own export, which is where they belong.
      db
        .select({
          name: playlistsTable.name,
          owner: usersTable.username,
          joinedAt: playlistCollaboratorsTable.createdAt,
        })
        .from(playlistCollaboratorsTable)
        .innerJoin(playlistsTable, eq(playlistsTable.id, playlistCollaboratorsTable.playlistId))
        .leftJoin(usersTable, eq(usersTable.clerkId, playlistsTable.userId))
        .where(eq(playlistCollaboratorsTable.userId, clerkUserId)),
      db
        .select({
          tmdbId: filmCommentsTable.tmdbId,
          mediaType: filmCommentsTable.mediaType,
          body: filmCommentsTable.body,
          createdAt: filmCommentsTable.createdAt,
        })
        .from(filmCommentsTable)
        .where(eq(filmCommentsTable.userId, clerkUserId)),
      db
        .select({
          tmdbId: filmCommunityRatingsTable.tmdbId,
          mediaType: filmCommunityRatingsTable.mediaType,
          rating: filmCommunityRatingsTable.rating,
        })
        .from(filmCommunityRatingsTable)
        .where(eq(filmCommunityRatingsTable.userId, clerkUserId)),
      db
        .select({ clerkId: followsTable.followeeId, status: followsTable.status })
        .from(followsTable)
        .where(eq(followsTable.followerId, clerkUserId)),
      db
        .select({ clerkId: followsTable.followerId, status: followsTable.status })
        .from(followsTable)
        .where(eq(followsTable.followeeId, clerkUserId)),
    ]);

  // One query for every playlist's films rather than one per playlist,
  // which on an account with forty lists is forty round trips to Neon for
  // a file somebody is waiting on.
  const ids = ownPlaylists.map((pl) => pl.id);
  const items = ids.length
    ? await db
        .select({
          playlistId: playlistItemsTable.playlistId,
          tmdbId: playlistItemsTable.tmdbId,
          filmTitle: playlistItemsTable.filmTitle,
          sourceUrl: playlistItemsTable.sourceUrl,
        })
        .from(playlistItemsTable)
        .where(inArray(playlistItemsTable.playlistId, ids))
    : [];

  const byPlaylist = new Map<number, typeof items>();
  for (const it of items) {
    const list = byPlaylist.get(it.playlistId) ?? [];
    list.push(it);
    byPlaylist.set(it.playlistId, list);
  }

  res.json({
    exportedAt: new Date().toISOString(),
    account,
    films,
    playlists: ownPlaylists.map((pl) => ({
      name: pl.name,
      isPublic: pl.isPublic,
      createdAt: pl.createdAt,
      films: (byPlaylist.get(pl.id) ?? []).map(({ playlistId: _pid, ...film }) => film),
    })),
    collaborations,
    comments,
    communityRatings,
    follows: { following, followers },
  });
});

router.delete("/users/me", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;

  await deleteUserData(clerkUserId);

  // Delete the Clerk identity here rather than from the app.
  //
  // The client used to call user.delete() itself once this returned, and it
  // failed with "needs to supply an active session": Clerk treats deleting a
  // user as a sensitive action behind reverification, and native support for
  // that prompt is still being built. The result was the worst possible
  // split — every row above deleted, the Clerk account still alive, and the
  // user able to sign back in to an empty locker as though nothing had
  // happened.
  //
  // From here it is a backend call authenticated by the secret key, so no
  // reverification applies. Deliberately after the rows are gone: if this
  // throws, the account still exists and the user can sign in and retry,
  // which is recoverable. The reverse — identity gone, rows behind it — is
  // not.
  try {
    await clerkClient.users.deleteUser(clerkUserId);
  } catch (err) {
    req.log.error({ err, clerkUserId }, "account deletion: Clerk user delete failed");
    res.status(502).json({
      error: "Your data was deleted, but the account itself could not be removed. Please try again.",
    });
    return;
  }

  res.status(204).send();
});

// ── GET /users/search?q= ──────────────────────────────────────────────────────
// Search users by username or email (partial match, case-insensitive) — the
// response never includes another user's email address, only their public
// profile fields.
// Never returns the calling user themselves.

router.get("/users/search", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;
  const q = String(req.query.q ?? "").trim();

  if (!q || q.length < 2) {
    res.status(400).json({ error: "q must be at least 2 characters" });
    return;
  }

  const pattern = `%${q}%`;

  const rows = await db
    .select({
      clerkId: usersTable.clerkId,
      username: usersTable.username,
      displayInitials: usersTable.displayInitials,
      isPrivate: usersTable.isPrivate,
      avatarUrl: usersTable.avatarUrl,
      email: usersTable.email,
    })
    .from(usersTable)
    .where(
      or(
        ilike(usersTable.username, pattern),
        ilike(usersTable.email, pattern)
      )
    )
    .limit(20);

  // Exclude self, and never expose another user's email address in the response
  const users = rows
    .filter((r) => r.clerkId !== clerkUserId)
    .map(({ clerkId, username, displayInitials, isPrivate, avatarUrl }) => ({ clerkId, username, displayInitials, isPrivate, avatarUrl }));

  res.json({ users });
});

// ── GET /users/:id/profile ─────────────────────────────────────────────────────
// Another user's public profile: their PublicUserProfile fields, the
// caller's follow status toward them, headline stats (films watched,
// reviews given, public playlist count — always shown, even for a private
// account the caller doesn't follow), and their public playlists — the
// actual list is only included when the account is public, the caller is
// the account itself, or the caller is an accepted follower; otherwise
// publicPlaylists is null and only the count above stands in for it.

router.get("/users/:id/profile", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;
  const targetId = String(req.params.id ?? "").trim();
  if (!targetId) {
    res.status(400).json({ error: "id path param is required" });
    return;
  }

  const [target] = await db
    .select({
      clerkId: usersTable.clerkId,
      username: usersTable.username,
      displayInitials: usersTable.displayInitials,
      isPrivate: usersTable.isPrivate,
      avatarUrl: usersTable.avatarUrl,
    })
    .from(usersTable)
    .where(eq(usersTable.clerkId, targetId));

  // Treat a blocked-either-way relationship the same as "not found" —
  // matches how blocks are enforced elsewhere, and doesn't reveal that a
  // block exists.
  if (!target || (await isBlockedEitherWay(clerkUserId, targetId))) {
    res.status(404).json({ error: "User not found." });
    return;
  }

  const isSelf = clerkUserId === targetId;

  let followStatus: "self" | "none" | "pending" | "accepted" = "self";
  // The reverse edge matters to the caller now that messaging requires a
  // mutual follow: without it the app can show that you follow someone but
  // not why the conversation is unavailable.
  let followsYou = false;
  if (!isSelf) {
    const [[edge], [reverseEdge]] = await Promise.all([
      db
        .select({ status: followsTable.status })
        .from(followsTable)
        .where(and(eq(followsTable.followerId, clerkUserId), eq(followsTable.followeeId, targetId))),
      db
        .select({ status: followsTable.status })
        .from(followsTable)
        .where(and(eq(followsTable.followerId, targetId), eq(followsTable.followeeId, clerkUserId))),
    ]);
    followStatus = edge ? (edge.status as "pending" | "accepted") : "none";
    // A pending request the other way is not a follow yet, so it does not
    // count — only an accepted one puts them on the way to being Film Pals.
    followsYou = reverseEdge?.status === "accepted";
  }

  const canViewDetails = isSelf || !target.isPrivate || followStatus === "accepted";

  const [[watchedRow], [watchlistCountRow], [reviewRow], [playlistCountRow], [followerRow], [followingRow]] =
    await Promise.all([
      db
        .select({ value: count() })
        .from(moviesTable)
        .where(and(eq(moviesTable.clerkUserId, targetId), eq(moviesTable.isWatched, true))),
      db
        .select({ value: count() })
        .from(moviesTable)
        .where(and(eq(moviesTable.clerkUserId, targetId), eq(moviesTable.isWatched, false))),
      db.select({ value: count() }).from(filmCommentsTable).where(eq(filmCommentsTable.userId, targetId)),
      db
        .select({ value: count() })
        .from(playlistsTable)
        .where(and(eq(playlistsTable.userId, targetId), eq(playlistsTable.isPublic, true))),
      db
        .select({ value: count() })
        .from(followsTable)
        .where(and(eq(followsTable.followeeId, targetId), eq(followsTable.status, "accepted"))),
      db
        .select({ value: count() })
        .from(followsTable)
        .where(and(eq(followsTable.followerId, targetId), eq(followsTable.status, "accepted"))),
    ]);

  let publicPlaylists = null;
  if (canViewDetails) {
    const rows = await db
      .select({
        id: playlistsTable.id,
        userId: playlistsTable.userId,
        name: playlistsTable.name,
        description: playlistsTable.description,
        isPublic: playlistsTable.isPublic,
        createdAt: playlistsTable.createdAt,
        updatedAt: playlistsTable.updatedAt,
        itemCount: count(playlistItemsTable.id),
        coverPosters: sql<string[]>`
          array_agg(${playlistItemsTable.posterUrl} ORDER BY ${playlistItemsTable.addedAt} DESC)
          FILTER (WHERE ${playlistItemsTable.id} IS NOT NULL)
        `.as("cover_posters"),
      })
      .from(playlistsTable)
      .leftJoin(playlistItemsTable, eq(playlistItemsTable.playlistId, playlistsTable.id))
      .where(and(eq(playlistsTable.userId, targetId), eq(playlistsTable.isPublic, true)))
      .groupBy(playlistsTable.id)
      .orderBy(desc(playlistsTable.updatedAt));

    publicPlaylists = rows.map((r) => ({ ...r, coverPosters: (r.coverPosters ?? []).slice(0, 4) }));
  }

  /**
   * What the profile actually shows.
   *
   * Four sections, two different privacy bars, which is the whole reason
   * they are fetched separately rather than as one activity list:
   *
   *  - ratings, comments and the WATCHLIST ride on canViewDetails, the
   *    same one-way bar the playlists use;
   *  - watched films need a mutual follow, matching GET /users/:id/watched.
   *    That gate is why a profile's headline imagery cannot come from here:
   *    for anybody you have just discovered this is null, and a hero built
   *    on it would be blank exactly when a profile most needs to look
   *    worth following.
   *
   * The two halves of a locker are deliberately not equally private. What
   * somebody has watched is a record of what they did; a watchlist is
   * nearer a wishlist, and is the part that makes a stranger worth
   * following — so it sits on the looser bar, and is the section the
   * headline imagery CAN come from.
   */
  const RECENT_RATINGS = 12;
  const RECENT_COMMENTS = 3;
  const RECENT_WATCHED = 12;
  const RECENT_WATCHLIST = 12;

  const canViewWatched = isSelf || (followStatus === "accepted" && followsYou);

  const [ratingRows, commentRows, watchedRows, watchlistRows] = await Promise.all([
    canViewDetails
      ? db
          .select({
            tmdbId: filmCommunityRatingsTable.tmdbId,
            mediaType: filmCommunityRatingsTable.mediaType,
            rating: filmCommunityRatingsTable.rating,
            at: filmCommunityRatingsTable.createdAt,
          })
          .from(filmCommunityRatingsTable)
          .where(eq(filmCommunityRatingsTable.userId, targetId))
          .orderBy(desc(filmCommunityRatingsTable.createdAt))
          .limit(RECENT_RATINGS)
      : Promise.resolve(null),

    canViewDetails
      ? db
          .select({
            tmdbId: filmCommentsTable.tmdbId,
            mediaType: filmCommentsTable.mediaType,
            body: filmCommentsTable.body,
            at: filmCommentsTable.createdAt,
          })
          .from(filmCommentsTable)
          .where(eq(filmCommentsTable.userId, targetId))
          .orderBy(desc(filmCommentsTable.createdAt))
          .limit(RECENT_COMMENTS)
      : Promise.resolve(null),

    canViewWatched
      ? db
          .select({
            tmdbId: moviesTable.tmdbId,
            mediaType: moviesTable.mediaType,
            title: moviesTable.title,
            posterUrl: moviesTable.posterUrl,
            releaseYear: moviesTable.releaseYear,
            rating: moviesTable.rating,
            watchedAt: moviesTable.watchedAt,
            addedAt: moviesTable.addedAt,
          })
          .from(moviesTable)
          .where(and(eq(moviesTable.clerkUserId, targetId), eq(moviesTable.isWatched, true)))
          // Coalesced, not "watched_at DESC, added_at DESC". Postgres sorts
          // NULLs first on a descending order, and watched_at is null on
          // rows marked watched before that column existed — so the plain
          // version puts the oldest entries in the library at the top of a
          // section headed "Recently watched".
          .orderBy(desc(sql`coalesce(${moviesTable.watchedAt}, ${moviesTable.addedAt})`))
          .limit(RECENT_WATCHED)
      : Promise.resolve(null),

    // canViewDetails, not canViewWatched — see the note above on why the
    // two halves of a locker sit on different bars.
    canViewDetails
      ? db
          .select({
            tmdbId: moviesTable.tmdbId,
            mediaType: moviesTable.mediaType,
            title: moviesTable.title,
            posterUrl: moviesTable.posterUrl,
            releaseYear: moviesTable.releaseYear,
            // Their own score, which on an UNWATCHED film is almost always
            // null — carried anyway rather than omitted, because somebody
            // can rate a film they saw before they used the app and then
            // save it to watch again.
            rating: moviesTable.rating,
            watchedAt: moviesTable.watchedAt,
            addedAt: moviesTable.addedAt,
          })
          .from(moviesTable)
          .where(and(eq(moviesTable.clerkUserId, targetId), eq(moviesTable.isWatched, false)))
          // addedAt alone: watchedAt is null on every row here by
          // definition, so there is nothing to coalesce.
          .orderBy(desc(moviesTable.addedAt))
          .limit(RECENT_WATCHLIST)
      : Promise.resolve(null),
  ]);

  // Ratings and comments keep a TMDB id and nothing else, so one resolve
  // covers both — and the two sections overlap heavily in practice, since
  // people tend to write about the films they rate.
  // Watched and watchlist rows carry their own title and poster, so only
  // the ratings and comments need resolving.
  const needsResolving = [...(ratingRows ?? []), ...(commentRows ?? [])];
  const cards: Map<string, FilmCard> = needsResolving.length
    ? await resolveFilmCards(needsResolving)
    : new Map();

  // Keyed by kind and id together, because a tmdb_id on its own names two
  // different titles.
  const card = (ref: { tmdbId: number; mediaType?: string | null }) =>
    cards.get(filmCardKey(ref));

  const recentRatings =
    ratingRows === null
      ? null
      : ratingRows.map((r) => ({
          tmdbId: r.tmdbId,
          mediaType: r.mediaType,
          title: card(r)?.title ?? null,
          posterUrl: card(r)?.posterUrl ?? null,
          releaseYear: card(r)?.releaseYear ?? null,
          rating: r.rating,
          comment: null,
          at: r.at,
        }));

  const recentComments =
    commentRows === null
      ? null
      : commentRows.map((c) => ({
          tmdbId: c.tmdbId,
          mediaType: c.mediaType,
          title: card(c)?.title ?? null,
          posterUrl: card(c)?.posterUrl ?? null,
          releaseYear: card(c)?.releaseYear ?? null,
          rating: null,
          comment: c.body,
          at: c.at,
        }));

  const recentWatched =
    watchedRows === null
      ? null
      : watchedRows.map((m) => ({
          tmdbId: m.tmdbId,
          mediaType: m.mediaType,
          title: m.title,
          posterUrl: m.posterUrl || null,
          releaseYear: m.releaseYear || null,
          rating: m.rating,
          comment: null,
          // watchedAt is nullable on rows marked watched before it existed.
          at: m.watchedAt ?? m.addedAt,
        }));

  const recentWatchlist =
    watchlistRows === null
      ? null
      : watchlistRows.map((m) => ({
          tmdbId: m.tmdbId,
          mediaType: m.mediaType,
          title: m.title,
          posterUrl: m.posterUrl || null,
          releaseYear: m.releaseYear || null,
          rating: m.rating,
          comment: null,
          // When they saved it. There is no watchedAt on an unwatched
          // film, so "at" is the only date this section can be about.
          at: m.addedAt,
        }));

  res.json({
    user: target,
    followStatus,
    followsYou,
    stats: {
      watchedCount: watchedRow.value,
      watchlistCount: watchlistCountRow.value,
      reviewCount: reviewRow.value,
      publicPlaylistCount: playlistCountRow.value,
      followerCount: followerRow.value,
      followingCount: followingRow.value,
    },
    publicPlaylists,
    recentRatings,
    recentComments,
    recentWatched,
    recentWatchlist,
  });
});

// ── GET /users/:id/watched ───────────────────────────────────────────────────
// Another user's watched films. Gated on a MUTUAL accepted follow (both
// directions — i.e. "Film Pals") rather than the one-way accepted-follower
// gate used for playlists: individual watched films are more personal than
// a curated public playlist, so this uses the stricter bar.

// ── GET /users/:id/followers and /users/:id/following ────────────────────────
// Who follows this person, and who they follow.
//
// The counts on the profile are public; these lists are not. A private
// account's lists are visible only to the account itself and to accepted
// followers — the same one-way bar the playlists use, rather than the
// mutual one guarding watched films, because who somebody follows is far
// less personal than what they have been watching.

/** Both lists need the same four checks, so they share them. */
async function resolveListAccess(
  callerId: string,
  targetId: string
): Promise<{ ok: true } | { ok: false; status: 403 | 404; error: string }> {
  if (!targetId) {
    return { ok: false, status: 404, error: "User not found." };
  }

  const [target] = await db
    .select({ clerkId: usersTable.clerkId, isPrivate: usersTable.isPrivate })
    .from(usersTable)
    .where(eq(usersTable.clerkId, targetId));

  // A block reads as "not found" here as it does everywhere else, so the
  // response never reveals that one exists.
  if (!target || (await isBlockedEitherWay(callerId, targetId))) {
    return { ok: false, status: 404, error: "User not found." };
  }

  if (callerId === targetId || !target.isPrivate) return { ok: true };

  const [edge] = await db
    .select({ id: followsTable.id })
    .from(followsTable)
    .where(
      and(
        eq(followsTable.followerId, callerId),
        eq(followsTable.followeeId, targetId),
        eq(followsTable.status, "accepted")
      )
    );

  return edge
    ? { ok: true }
    : { ok: false, status: 403, error: "This account is private." };
}

const FOLLOW_LIST_COLUMNS = {
  clerkId: usersTable.clerkId,
  username: usersTable.username,
  displayInitials: usersTable.displayInitials,
  isPrivate: usersTable.isPrivate,
  avatarUrl: usersTable.avatarUrl,
};

router.get("/users/:id/followers", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;
  const targetId = String(req.params.id ?? "").trim();

  const access = await resolveListAccess(clerkUserId, targetId);
  if (!access.ok) {
    res.status(access.status).json({ error: access.error });
    return;
  }

  const users = await db
    .select(FOLLOW_LIST_COLUMNS)
    .from(followsTable)
    .innerJoin(usersTable, eq(followsTable.followerId, usersTable.clerkId))
    .where(and(eq(followsTable.followeeId, targetId), eq(followsTable.status, "accepted")))
    .orderBy(desc(followsTable.createdAt));

  res.json({ users });
});

router.get("/users/:id/following", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;
  const targetId = String(req.params.id ?? "").trim();

  const access = await resolveListAccess(clerkUserId, targetId);
  if (!access.ok) {
    res.status(access.status).json({ error: access.error });
    return;
  }

  const users = await db
    .select(FOLLOW_LIST_COLUMNS)
    .from(followsTable)
    .innerJoin(usersTable, eq(followsTable.followeeId, usersTable.clerkId))
    .where(and(eq(followsTable.followerId, targetId), eq(followsTable.status, "accepted")))
    .orderBy(desc(followsTable.createdAt));

  res.json({ users });
});

router.get("/users/:id/watched", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;
  const targetId = String(req.params.id ?? "").trim();
  if (!targetId) {
    res.status(400).json({ error: "id path param is required" });
    return;
  }

  if (targetId !== clerkUserId) {
    // Blocking already deletes the follow rows in both directions (see
    // POST /blocks), so the mutual-follow gate below would fail anyway —
    // but stated explicitly so this route doesn't silently depend on that
    // side effect surviving future changes to what blocking does.
    if (await isBlockedEitherWay(clerkUserId, targetId)) {
      res.status(404).json({ error: "User not found." });
      return;
    }

    const [theyFollowMe, iFollowThem] = await Promise.all([
      db
        .select({ id: followsTable.id })
        .from(followsTable)
        .where(and(eq(followsTable.followerId, targetId), eq(followsTable.followeeId, clerkUserId), eq(followsTable.status, "accepted"))),
      db
        .select({ id: followsTable.id })
        .from(followsTable)
        .where(and(eq(followsTable.followerId, clerkUserId), eq(followsTable.followeeId, targetId), eq(followsTable.status, "accepted"))),
    ]);

    if (theyFollowMe.length === 0 || iFollowThem.length === 0) {
      res.status(403).json({ error: "You can only see watched films for accounts that follow each other." });
      return;
    }
  }

  // Columns listed rather than `select()`, because this is somebody ELSE'S
  // locker. A whole-row select hands out every column the table ever gains,
  // and the response schema is the only thing deciding what reaches the
  // client — which is a quiet way to leak the next private column somebody
  // adds. source_url is exactly that: the post this person was reading when
  // they saved the film, which is theirs and not part of "what have you
  // watched". Listing the columns makes including one a decision.
  const movies = await db
    .select({
      id: moviesTable.id,
      tmdbId: moviesTable.tmdbId,
      mediaType: moviesTable.mediaType,
      title: moviesTable.title,
      releaseYear: moviesTable.releaseYear,
      posterUrl: moviesTable.posterUrl,
      overview: moviesTable.overview,
      director: moviesTable.director,
      cast: moviesTable.cast,
      genres: moviesTable.genres,
      language: moviesTable.language,
      runtime: moviesTable.runtime,
      tmdbRating: moviesTable.tmdbRating,
      watchProviders: moviesTable.watchProviders,
      rating: moviesTable.rating,
      isWatched: moviesTable.isWatched,
      watchedAt: moviesTable.watchedAt,
      addedAt: moviesTable.addedAt,
    })
    .from(moviesTable)
    .where(and(eq(moviesTable.clerkUserId, targetId), eq(moviesTable.isWatched, true)))
    .orderBy(desc(moviesTable.watchedAt));

  res.json(ListMoviesResponse.parse({ movies }));
});

// ── GET /users/:id/watchlist ─────────────────────────────────────────────────
// Another user's watchlist: saved, not yet watched.
//
// The one-way accepted-follower gate, via resolveListAccess — the same bar
// the playlists and the follower lists use, and deliberately LOOSER than
// the mutual-follow gate on /users/:id/watched above.
//
// The two halves of a locker are not equally private. What somebody has
// watched is a record of what they did; a watchlist is nearer a wishlist,
// and it is the half that makes a stranger worth following in the first
// place — a public profile that shows nothing until you have both followed
// each other gives a visitor no reason to.
//
// resolveListAccess rather than the hand-rolled checks the watched route
// uses, so the block handling and the "a block reads as 404" rule come
// from one place instead of being restated.

router.get("/users/:id/watchlist", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;
  const targetId = String(req.params.id ?? "").trim();
  if (!targetId) {
    res.status(400).json({ error: "id path param is required" });
    return;
  }

  const access = await resolveListAccess(clerkUserId, targetId);
  if (!access.ok) {
    res.status(access.status).json({ error: access.error });
    return;
  }

  // Columns listed rather than `select()`, for the same reason as the
  // watched route: this is somebody ELSE'S locker, and source_url — the
  // post they were reading when they saved the film — is theirs. A
  // whole-row select would hand out every column the table ever gains.
  const movies = await db
    .select({
      id: moviesTable.id,
      tmdbId: moviesTable.tmdbId,
      mediaType: moviesTable.mediaType,
      title: moviesTable.title,
      releaseYear: moviesTable.releaseYear,
      posterUrl: moviesTable.posterUrl,
      overview: moviesTable.overview,
      director: moviesTable.director,
      cast: moviesTable.cast,
      genres: moviesTable.genres,
      language: moviesTable.language,
      runtime: moviesTable.runtime,
      tmdbRating: moviesTable.tmdbRating,
      watchProviders: moviesTable.watchProviders,
      rating: moviesTable.rating,
      isWatched: moviesTable.isWatched,
      watchedAt: moviesTable.watchedAt,
      addedAt: moviesTable.addedAt,
    })
    .from(moviesTable)
    .where(and(eq(moviesTable.clerkUserId, targetId), eq(moviesTable.isWatched, false)))
    // When they saved it: watchedAt is null on every row here.
    .orderBy(desc(moviesTable.addedAt));

  res.json(ListMoviesResponse.parse({ movies }));
});

// ── PUT /users/push-token ─────────────────────────────────────────────────────

router.put("/users/push-token", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;

  const body = UpdatePushTokenBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const { expoPushToken } = body.data;

  await db
    .update(usersTable)
    .set({ expoPushToken })
    .where(eq(usersTable.clerkId, clerkUserId));

  res.status(204).send();
});

export default router;
