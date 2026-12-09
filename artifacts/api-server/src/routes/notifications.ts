import { Router, type IRouter } from "express";
import { and, eq, or, desc, inArray } from "drizzle-orm";
import { db, filmNotificationsTable, conversationMessagesTable, playlistSharesTable, playlistsTable, usersTable, followsTable } from "@workspace/db";
import {
  SendNotificationBody,
  GetNotificationsResponse,
  SendNotificationResponse,
  MarkNotificationReadParams,
  MarkNotificationReadResponse,
  GetNotificationUsersResponse,
  GetConversationsResponse,
  SendConversationMessageBody,
} from "@workspace/api-zod";
import { requireAuth, type AuthedRequest } from "../middlewares/requireAuth";
import { areFilmPals } from "../lib/filmPals";
import { sendPush } from "../lib/push";
import { logger } from "../lib/logger";
import { isBlockedEitherWay, getMutualBlockSet } from "../lib/blocks";
import { normalizeMediaType } from "../lib/tmdb";


const router: IRouter = Router();

// ── GET /notifications/users ─────────────────────────────────────────────────
// Everyone the caller follows, each marked with whether they follow back.
//
// One direction is the right bar for this list's original job — you can
// recommend a film to somebody you follow, whether or not they follow you.
// Collaborating on a playlist needs BOTH directions (see lib/filmPals),
// and the sheet offering that was using this list unfiltered, so it put up
// names the server then refused with "You can only invite Film Pals". The
// picker offered somebody and the invite said no: a dead end with no way
// for the person to tell which of their friends would work.
//
// Marked here rather than filtered here, because the two callers want
// different sets and the one that needs the narrower one can say so.
//
// Must be registered before /notifications/:id/read to avoid route collision.

router.get("/notifications/users", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;

  // Join follows → users to return only people this caller actively follows
  // (an accepted relationship — a still-pending request to a private user
  // doesn't grant permission to recommend films to them yet).
  const users = await db
    .select({
      clerkId: usersTable.clerkId,
      username: usersTable.username,
      displayInitials: usersTable.displayInitials,
      avatarUrl: usersTable.avatarUrl,
    })
    .from(followsTable)
    .innerJoin(usersTable, eq(followsTable.followeeId, usersTable.clerkId))
    .where(and(eq(followsTable.followerId, clerkUserId), eq(followsTable.status, "accepted")))
    .orderBy(usersTable.username);

  // The other direction, in one query rather than one per person.
  const backRows = users.length
    ? await db
        .select({ followerId: followsTable.followerId })
        .from(followsTable)
        .where(
          and(
            eq(followsTable.followeeId, clerkUserId),
            eq(followsTable.status, "accepted"),
            inArray(followsTable.followerId, users.map((u) => u.clerkId))
          )
        )
    : [];
  const followsMeBack = new Set(backRows.map((r) => r.followerId));

  res.json(
    GetNotificationUsersResponse.parse({
      users: users.map((u) => ({ ...u, isFilmPal: followsMeBack.has(u.clerkId) })),
    })
  );
});

// ── GET /notifications/conversations ─────────────────────────────────────────
// The inbox list. Registered before /notifications/:id/read for the same
// reason /notifications/users is: Express would otherwise match
// "conversations" as an :id.

router.get("/notifications/conversations", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;

  /**
   * Both halves of every conversation, in both directions.
   *
   * GET /notifications answers a narrower question — recommendations sent TO
   * me — and the app used to group those rows into this list. That hid a
   * conversation until the other person had recommended something, so a
   * reaction to a film you recommended arrived as a push notification and
   * then appeared nowhere: the thread it belonged to was not in the list at
   * all. Messages are a first-class half of a conversation here.
   */
  const [blocked, recRows, msgRows, shareRows] = await Promise.all([
    // History survives a block — blocking clears the follow between two
    // people but leaves everything already sent in place — so the list has
    // to drop them itself or a blocked account keeps a row in the inbox.
    getMutualBlockSet(clerkUserId),

    db
      .select({
        id: filmNotificationsTable.id,
        fromUserId: filmNotificationsTable.fromUserId,
        toUserId: filmNotificationsTable.toUserId,
        tmdbId: filmNotificationsTable.tmdbId,
        mediaType: filmNotificationsTable.mediaType,
        filmTitle: filmNotificationsTable.filmTitle,
        posterUrl: filmNotificationsTable.posterUrl,
        isRead: filmNotificationsTable.isRead,
        createdAt: filmNotificationsTable.createdAt,
      })
      .from(filmNotificationsTable)
      .where(
        or(
          eq(filmNotificationsTable.toUserId, clerkUserId),
          eq(filmNotificationsTable.fromUserId, clerkUserId)
        )
      )
      .orderBy(desc(filmNotificationsTable.createdAt)),

    db
      .select({
        id: conversationMessagesTable.id,
        fromUserId: conversationMessagesTable.fromUserId,
        toUserId: conversationMessagesTable.toUserId,
        content: conversationMessagesTable.content,
        isRead: conversationMessagesTable.isRead,
        replyToNotificationId: conversationMessagesTable.replyToNotificationId,
        createdAt: conversationMessagesTable.createdAt,
        replyToFilmTitle: filmNotificationsTable.filmTitle,
      })
      .from(conversationMessagesTable)
      .leftJoin(
        filmNotificationsTable,
        eq(conversationMessagesTable.replyToNotificationId, filmNotificationsTable.id)
      )
      .where(
        or(
          eq(conversationMessagesTable.toUserId, clerkUserId),
          eq(conversationMessagesTable.fromUserId, clerkUserId)
        )
      )
      .orderBy(desc(conversationMessagesTable.createdAt)),

    // Playlists sent between these two, in either direction. A third kind
    // of thing in a conversation rather than a separate inbox: "Jake sent
    // you a list" belongs in the same thread as "Jake sent you a film".
    db
      .select({
        id: playlistSharesTable.id,
        fromUserId: playlistSharesTable.fromUserId,
        toUserId: playlistSharesTable.toUserId,
        isRead: playlistSharesTable.isRead,
        createdAt: playlistSharesTable.createdAt,
        playlistId: playlistSharesTable.playlistId,
        playlistName: playlistsTable.name,
      })
      .from(playlistSharesTable)
      .innerJoin(playlistsTable, eq(playlistsTable.id, playlistSharesTable.playlistId))
      .where(
        or(
          eq(playlistSharesTable.toUserId, clerkUserId),
          eq(playlistSharesTable.fromUserId, clerkUserId)
        )
      )
      .orderBy(desc(playlistSharesTable.createdAt)),
  ]);

  /** The person on the other end, whichever way round the row is. */
  const counterpart = (row: { fromUserId: string; toUserId: string }): string =>
    row.fromUserId === clerkUserId ? row.toUserId : row.fromUserId;

  type Item = {
    type: "recommendation" | "message" | "playlist";
    id: number;
    fromUserId: string;
    toUserId: string;
    createdAt: Date;
    tmdbId: number | null;
    mediaType: string | null;
    filmTitle: string | null;
    posterUrl: string | null;
    isRead: boolean | null;
    content: string | null;
    replyToNotificationId: number | null;
    replyToFilmTitle: string | null;
    playlistId: number | null;
    playlistName: string | null;
  };

  const grouped = new Map<string, { items: Item[]; unreadCount: number; posters: string[] }>();

  const bucket = (otherUserId: string) => {
    let entry = grouped.get(otherUserId);
    if (!entry) {
      entry = { items: [], unreadCount: 0, posters: [] };
      grouped.set(otherUserId, entry);
    }
    return entry;
  };

  for (const r of recRows) {
    const entry = bucket(counterpart(r));
    entry.items.push({
      type: "recommendation",
      id: r.id,
      fromUserId: r.fromUserId,
      toUserId: r.toUserId,
      createdAt: r.createdAt,
      tmdbId: r.tmdbId,
      mediaType: r.mediaType,
      filmTitle: r.filmTitle,
      posterUrl: r.posterUrl,
      isRead: r.isRead,
      content: null,
      replyToNotificationId: null,
      replyToFilmTitle: null,
      playlistId: null,
      playlistName: null,
    });
    // Only what they sent me can be unread; my own sends are not news to me.
    if (r.toUserId === clerkUserId && !r.isRead) entry.unreadCount += 1;
    // (the same rule applies to messages, below)
    entry.posters.push(r.posterUrl);
  }

  for (const m of msgRows) {
    const entry = bucket(counterpart(m));
    entry.items.push({
      type: "message",
      id: m.id,
      fromUserId: m.fromUserId,
      toUserId: m.toUserId,
      createdAt: m.createdAt,
      tmdbId: null,
      mediaType: null,
      filmTitle: null,
      posterUrl: null,
      isRead: m.isRead,
      content: m.content,
      replyToNotificationId: m.replyToNotificationId,
      replyToFilmTitle: m.replyToFilmTitle ?? null,
      playlistId: null,
      playlistName: null,
    });
    if (m.toUserId === clerkUserId && !m.isRead) entry.unreadCount += 1;
  }

  for (const p of shareRows) {
    const entry = bucket(counterpart(p));
    entry.items.push({
      type: "playlist",
      id: p.id,
      fromUserId: p.fromUserId,
      toUserId: p.toUserId,
      createdAt: p.createdAt,
      tmdbId: null,
      mediaType: null,
      filmTitle: null,
      posterUrl: null,
      isRead: p.isRead,
      content: null,
      replyToNotificationId: null,
      replyToFilmTitle: null,
      playlistId: p.playlistId,
      playlistName: p.playlistName,
    });
    if (p.toUserId === clerkUserId && !p.isRead) entry.unreadCount += 1;
  }

  // A conversation with someone whose account has since gone is not a
  // conversation any more, so the join decides who makes the list.
  const otherIds = [...grouped.keys()].filter((id) => !blocked.has(id));
  const people = otherIds.length
    ? await db
        .select({
          clerkId: usersTable.clerkId,
          username: usersTable.username,
          displayInitials: usersTable.displayInitials,
          avatarUrl: usersTable.avatarUrl,
        })
        .from(usersTable)
        .where(inArray(usersTable.clerkId, otherIds))
    : [];

  const conversations = people
    .map((person) => {
      const entry = grouped.get(person.clerkId)!;
      const items = entry.items.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return {
        user: person,
        lastItem: items[0],
        unreadCount: entry.unreadCount,
        posters: entry.posters.slice(0, 4),
      };
    })
    .sort((a, b) => b.lastItem.createdAt.getTime() - a.lastItem.createdAt.getTime());

  res.json(
    GetConversationsResponse.parse({
      conversations,
      unreadCount: conversations.reduce((sum, c) => sum + c.unreadCount, 0),
    })
  );
});

// ── GET /notifications ────────────────────────────────────────────────────────

router.get("/notifications", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;

  const rows = await db
    .select({
      id: filmNotificationsTable.id,
      fromUserId: filmNotificationsTable.fromUserId,
      toUserId: filmNotificationsTable.toUserId,
      tmdbId: filmNotificationsTable.tmdbId,
      mediaType: filmNotificationsTable.mediaType,
      filmTitle: filmNotificationsTable.filmTitle,
      posterUrl: filmNotificationsTable.posterUrl,
      isRead: filmNotificationsTable.isRead,
      createdAt: filmNotificationsTable.createdAt,
      fromUsername: usersTable.username,
      fromDisplayInitials: usersTable.displayInitials,
      fromAvatarUrl: usersTable.avatarUrl,
    })
    .from(filmNotificationsTable)
    .leftJoin(usersTable, eq(filmNotificationsTable.fromUserId, usersTable.clerkId))
    .where(eq(filmNotificationsTable.toUserId, clerkUserId))
    .orderBy(desc(filmNotificationsTable.createdAt));

  const unreadCount = rows.filter((r) => !r.isRead).length;

  const notifications = rows.map((r) => ({
    id: r.id,
    fromUserId: r.fromUserId,
    fromUsername: r.fromUsername ?? null,
    fromDisplayInitials: r.fromDisplayInitials ?? null,
    fromAvatarUrl: r.fromAvatarUrl ?? null,
    toUserId: r.toUserId,
    tmdbId: r.tmdbId,
    mediaType: r.mediaType,
    filmTitle: r.filmTitle,
    posterUrl: r.posterUrl,
    isRead: r.isRead,
    createdAt: r.createdAt,
  }));

  res.json(GetNotificationsResponse.parse({ notifications, unreadCount }));
});

// ── POST /notifications ───────────────────────────────────────────────────────

router.post("/notifications", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;

  const body = SendNotificationBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const { toUserId, tmdbId, filmTitle, posterUrl } = body.data;
  // Stored on the recommendation, not worked out later: it is the only
  // thing saying which of TMDB's two id spaces this id belongs to, so
  // without it a tap on a recommended series opens the film that happens
  // to share its number.
  const mediaType = normalizeMediaType(body.data.mediaType);

  // Cannot recommend to yourself
  if (toUserId === clerkUserId) {
    res.status(400).json({ error: "Cannot send a recommendation to yourself." });
    return;
  }

  // Blocking already removes any follow between the two (see POST /blocks),
  // so this is belt-and-suspenders on top of the follow check below — kept
  // explicit so this endpoint doesn't silently depend on that side effect.
  if (await isBlockedEitherWay(clerkUserId, toUserId)) {
    res.status(403).json({ error: "You can't send a recommendation to this user." });
    return;
  }

  // Enforce follow relationship — caller must have an accepted follow on the
  // recipient (a still-pending request to a private user isn't enough yet)
  const [followRow] = await db
    .select({ id: followsTable.id })
    .from(followsTable)
    .where(
      and(
        eq(followsTable.followerId, clerkUserId),
        eq(followsTable.followeeId, toUserId),
        eq(followsTable.status, "accepted")
      )
    );

  if (!followRow) {
    res.status(403).json({ error: "You can only recommend films to people you follow." });
    return;
  }

  // Verify the recipient exists
  const [recipient] = await db
    .select({ clerkId: usersTable.clerkId })
    .from(usersTable)
    .where(eq(usersTable.clerkId, toUserId));

  if (!recipient) {
    res.status(404).json({ error: "Recipient user not found." });
    return;
  }

  const [inserted] = await db
    .insert(filmNotificationsTable)
    .values({ fromUserId: clerkUserId, toUserId, tmdbId, mediaType, filmTitle, posterUrl })
    .returning();

  // Look up sender info and recipient's push token in parallel
  const [[sender], [recipientWithToken]] = await Promise.all([
    db
      .select({ username: usersTable.username, displayInitials: usersTable.displayInitials, avatarUrl: usersTable.avatarUrl })
      .from(usersTable)
      .where(eq(usersTable.clerkId, clerkUserId)),
    db
      .select({
        expoPushToken: usersTable.expoPushToken,
        notifyRecommendations: usersTable.notifyRecommendations,
      })
      .from(usersTable)
      .where(eq(usersTable.clerkId, toUserId)),
  ]);

  // Fire push notification — best-effort, never block the response
  // Deep-linked to the conversation rather than the inbox list: the tap
  // handler in the app's root layout pushes whatever route this names, and
  // landing on the list only to pick out the row that was just announced is
  // a tap and a search for no reason.
  void sendPush({
    // Silenced by the recipient's own setting rather than by not sending:
    // the row is already written and the in-app inbox still shows it, which
    // is the whole point of the preference being about the push and not
    // about the notification itself.
    token: recipientWithToken?.notifyRecommendations ? recipientWithToken?.expoPushToken : null,
    title: "🎬 New film recommendation",
    body: `${sender?.username ?? "Someone"} recommended "${filmTitle}" to you`,
    screen: `/inbox/${clerkUserId}`,
  });

  res.status(201).json(
    SendNotificationResponse.parse({
      id: inserted.id,
      fromUserId: inserted.fromUserId,
      fromUsername: sender?.username ?? null,
      fromDisplayInitials: sender?.displayInitials ?? null,
      fromAvatarUrl: sender?.avatarUrl ?? null,
      toUserId: inserted.toUserId,
      tmdbId: inserted.tmdbId,
      mediaType: inserted.mediaType,
      filmTitle: inserted.filmTitle,
      posterUrl: inserted.posterUrl,
      isRead: inserted.isRead,
      createdAt: inserted.createdAt,
    })
  );
});

// ── PATCH /notifications/:id/read ─────────────────────────────────────────────

router.patch("/notifications/:id/read", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;

  const params = MarkNotificationReadParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const { id } = params.data;

  const [updated] = await db
    .update(filmNotificationsTable)
    .set({ isRead: true })
    .where(
      and(
        eq(filmNotificationsTable.id, id),
        eq(filmNotificationsTable.toUserId, clerkUserId)
      )
    )
    .returning();

  if (!updated) {
    res.status(404).json({ error: "Notification not found." });
    return;
  }

  // Fetch sender info for the response
  const [sender] = await db
    .select({ username: usersTable.username, displayInitials: usersTable.displayInitials, avatarUrl: usersTable.avatarUrl })
    .from(usersTable)
    .where(eq(usersTable.clerkId, updated.fromUserId));

  res.json(
    MarkNotificationReadResponse.parse({
      id: updated.id,
      fromUserId: updated.fromUserId,
      fromUsername: sender?.username ?? null,
      fromDisplayInitials: sender?.displayInitials ?? null,
      fromAvatarUrl: sender?.avatarUrl ?? null,
      toUserId: updated.toUserId,
      tmdbId: updated.tmdbId,
      mediaType: updated.mediaType,
      filmTitle: updated.filmTitle,
      posterUrl: updated.posterUrl,
      isRead: updated.isRead,
      createdAt: updated.createdAt,
    })
  );
});

// Messaging requires the two people to be Film Pals. That check moved to
// lib/filmPals.ts, because collaborating on somebody's playlist asks the
// same question and two copies of it is how one of them gains a rule the
// other never gets. Its reasoning lives there now.

// ── GET /notifications/thread/:userId ─────────────────────────────────────────
// Merged, chronological chat feed with a specific user — recommendations sent
// either way, plus reactions/messages either way.

router.get("/notifications/thread/:userId", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;
  const otherUserId = String(req.params.userId ?? "").trim();
  if (!otherUserId) { res.status(400).json({ error: "userId is required" }); return; }

  const betweenUs = or(
    and(eq(filmNotificationsTable.fromUserId, otherUserId), eq(filmNotificationsTable.toUserId, clerkUserId)),
    and(eq(filmNotificationsTable.fromUserId, clerkUserId), eq(filmNotificationsTable.toUserId, otherUserId))
  );
  const messagesBetweenUs = or(
    and(eq(conversationMessagesTable.fromUserId, otherUserId), eq(conversationMessagesTable.toUserId, clerkUserId)),
    and(eq(conversationMessagesTable.fromUserId, clerkUserId), eq(conversationMessagesTable.toUserId, otherUserId))
  );

  const [recRows, msgRows, shareRows, [sender]] = await Promise.all([
    db
      .select({
        id: filmNotificationsTable.id,
        fromUserId: filmNotificationsTable.fromUserId,
        toUserId: filmNotificationsTable.toUserId,
        tmdbId: filmNotificationsTable.tmdbId,
        mediaType: filmNotificationsTable.mediaType,
        filmTitle: filmNotificationsTable.filmTitle,
        posterUrl: filmNotificationsTable.posterUrl,
        isRead: filmNotificationsTable.isRead,
        createdAt: filmNotificationsTable.createdAt,
      })
      .from(filmNotificationsTable)
      .where(betweenUs)
      .orderBy(desc(filmNotificationsTable.createdAt)),

    db
      .select({
        id: conversationMessagesTable.id,
        fromUserId: conversationMessagesTable.fromUserId,
        toUserId: conversationMessagesTable.toUserId,
        content: conversationMessagesTable.content,
        isRead: conversationMessagesTable.isRead,
        replyToNotificationId: conversationMessagesTable.replyToNotificationId,
        createdAt: conversationMessagesTable.createdAt,
        replyToFilmTitle: filmNotificationsTable.filmTitle,
      })
      .from(conversationMessagesTable)
      .leftJoin(filmNotificationsTable, eq(conversationMessagesTable.replyToNotificationId, filmNotificationsTable.id))
      .where(messagesBetweenUs)
      .orderBy(desc(conversationMessagesTable.createdAt)),

    // Playlists sent between these two. The conversation LIST already
    // carried them; without them here the inbox showed "sent you a list"
    // and opening it showed nothing — the row existed in the summary and
    // not in the thread it summarised.
    db
      .select({
        id: playlistSharesTable.id,
        fromUserId: playlistSharesTable.fromUserId,
        toUserId: playlistSharesTable.toUserId,
        isRead: playlistSharesTable.isRead,
        createdAt: playlistSharesTable.createdAt,
        playlistId: playlistSharesTable.playlistId,
        playlistName: playlistsTable.name,
      })
      .from(playlistSharesTable)
      .innerJoin(playlistsTable, eq(playlistsTable.id, playlistSharesTable.playlistId))
      .where(
        or(
          and(eq(playlistSharesTable.fromUserId, otherUserId), eq(playlistSharesTable.toUserId, clerkUserId)),
          and(eq(playlistSharesTable.fromUserId, clerkUserId), eq(playlistSharesTable.toUserId, otherUserId))
        )
      )
      .orderBy(desc(playlistSharesTable.createdAt)),

    db
      .select({ clerkId: usersTable.clerkId, username: usersTable.username, displayInitials: usersTable.displayInitials, avatarUrl: usersTable.avatarUrl })
      .from(usersTable)
      .where(eq(usersTable.clerkId, otherUserId)),
  ]);

  const feed = [
    ...recRows.map((r) => ({
      type: "recommendation" as const,
      id: r.id,
      fromUserId: r.fromUserId,
      toUserId: r.toUserId,
      createdAt: r.createdAt,
      tmdbId: r.tmdbId,
      mediaType: r.mediaType,
      filmTitle: r.filmTitle,
      posterUrl: r.posterUrl,
      isRead: r.isRead,
      content: null,
      replyToNotificationId: null,
      replyToFilmTitle: null,
      playlistId: null,
      playlistName: null,
    })),
    ...msgRows.map((m) => ({
      type: "message" as const,
      id: m.id,
      fromUserId: m.fromUserId,
      toUserId: m.toUserId,
      createdAt: m.createdAt,
      tmdbId: null,
      mediaType: null,
      filmTitle: null,
      posterUrl: null,
      isRead: m.isRead,
      content: m.content,
      replyToNotificationId: m.replyToNotificationId,
      replyToFilmTitle: m.replyToFilmTitle ?? null,
      playlistId: null,
      playlistName: null,
    })),
    ...shareRows.map((p) => ({
      type: "playlist" as const,
      id: p.id,
      fromUserId: p.fromUserId,
      toUserId: p.toUserId,
      createdAt: p.createdAt,
      tmdbId: null,
      mediaType: null,
      filmTitle: null,
      posterUrl: null,
      isRead: p.isRead,
      content: null,
      replyToNotificationId: null,
      replyToFilmTitle: null,
      playlistId: p.playlistId,
      playlistName: p.playlistName,
    })),
  ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  /**
   * Opening the thread reads everything in it that came from them —
   * recommendations and reactions alike.
   *
   * Awaited, and that is the whole point. These were fired as
   * `void db.update(...)`, which looks like a deliberate
   * background write and is in fact nothing at all: a drizzle builder is
   * lazy, it sends no SQL until something calls `.then()`, and `void`
   * discards it without ever doing so. Nothing has ever been marked read by
   * opening a thread.
   *
   * Awaiting also closes a race that would have remained even if the write
   * had run. The app invalidates its conversation list the moment this
   * response arrives, so an unawaited update can easily still be in flight
   * when the refetch reads the same rows — and the badge comes back.
   *
   * A failure still must not fail the request: the caller asked for the
   * thread, not for its read state, and an unread badge that clears on the
   * next open is a far smaller thing to lose than the screen.
   */
  await Promise.all([
    db
      .update(filmNotificationsTable)
      .set({ isRead: true })
      .where(
        and(
          eq(filmNotificationsTable.fromUserId, otherUserId),
          eq(filmNotificationsTable.toUserId, clerkUserId),
          eq(filmNotificationsTable.isRead, false)
        )
      ),
    db
      .update(conversationMessagesTable)
      .set({ isRead: true })
      .where(
        and(
          eq(conversationMessagesTable.fromUserId, otherUserId),
          eq(conversationMessagesTable.toUserId, clerkUserId),
          eq(conversationMessagesTable.isRead, false)
        )
      ),
    // The third kind of unread thing in a thread. Left out, a sent playlist
    // would light the badge and nothing could ever clear it — the same
    // shape as the bug where opening a thread marked nothing read at all.
    db
      .update(playlistSharesTable)
      .set({ isRead: true })
      .where(
        and(
          eq(playlistSharesTable.fromUserId, otherUserId),
          eq(playlistSharesTable.toUserId, clerkUserId),
          eq(playlistSharesTable.isRead, false)
        )
      ),
  ]).catch((err) => {
    logger.warn({ err, otherUserId }, "failed to mark thread as read");
  });

  /**
   * Whether this thread can be written in, and what to offer if not.
   *
   * The screen had no way to know. It showed its composer to everybody,
   * the send failed with a 403, and the client turned that into "Could
   * not send that" -- so somebody who had just been recommended a film by
   * a person they do not follow was told nothing about why they could not
   * answer, and given nothing to do about it.
   *
   * Only the viewer's own follow direction goes out. Whether the OTHER
   * person follows them is the other person's business, and "they have
   * not followed you back" is already everything the screen needs to say.
   */
  const [canMessage, [yourFollowRow]] = await Promise.all([
    areFilmPals(clerkUserId, otherUserId),
    db
      .select({ status: followsTable.status })
      .from(followsTable)
      .where(
        and(
          eq(followsTable.followerId, clerkUserId),
          eq(followsTable.followeeId, otherUserId)
        )
      ),
  ]);

  const yourFollow =
    yourFollowRow?.status === "accepted"
      ? "accepted"
      : yourFollowRow?.status === "pending"
        ? "pending"
        : "none";

  res.json({ sender: sender ?? null, feed, canMessage, yourFollow });
});

// ── POST /notifications/thread/:userId/messages ───────────────────────────────
// Send a reaction/message from the fixed vocabulary — either a reply to a
// specific film recommendation, or a standalone message. Works even when no
// recommendation exists between the two users, as long as either follows the
// other (mirrors the reciprocity already implied by /notifications).

router.post("/notifications/thread/:userId/messages", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;
  const otherUserId = String(req.params.userId ?? "").trim();
  if (!otherUserId) { res.status(400).json({ error: "userId is required" }); return; }
  if (otherUserId === clerkUserId) { res.status(400).json({ error: "Cannot message yourself." }); return; }

  const body = SendConversationMessageBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const { content, replyToNotificationId } = body.data;

  const [recipient] = await db
    .select({
      clerkId: usersTable.clerkId,
      expoPushToken: usersTable.expoPushToken,
      notifyMessages: usersTable.notifyMessages,
    })
    .from(usersTable)
    .where(eq(usersTable.clerkId, otherUserId));
  if (!recipient) { res.status(404).json({ error: "User not found." }); return; }

  if (!(await areFilmPals(clerkUserId, otherUserId))) {
    res.status(403).json({ error: "You can only message Film Pals — people you follow who follow you back." });
    return;
  }

  let replyToFilmTitle: string | null = null;
  if (replyToNotificationId != null) {
    const [notif] = await db
      .select({ id: filmNotificationsTable.id, filmTitle: filmNotificationsTable.filmTitle, fromUserId: filmNotificationsTable.fromUserId, toUserId: filmNotificationsTable.toUserId })
      .from(filmNotificationsTable)
      .where(eq(filmNotificationsTable.id, replyToNotificationId));

    const involvesBothUsers =
      notif &&
      ((notif.fromUserId === clerkUserId && notif.toUserId === otherUserId) ||
        (notif.fromUserId === otherUserId && notif.toUserId === clerkUserId));

    if (!involvesBothUsers) {
      res.status(404).json({ error: "Recommendation not found." });
      return;
    }
    replyToFilmTitle = notif.filmTitle;
  }

  const [inserted] = await db
    .insert(conversationMessagesTable)
    .values({ fromUserId: clerkUserId, toUserId: otherUserId, content, replyToNotificationId: replyToNotificationId ?? null })
    .returning();

  // Best-effort push to the recipient
  if (recipient.expoPushToken && recipient.notifyMessages) {
    const [sender] = await db.select({ username: usersTable.username }).from(usersTable).where(eq(usersTable.clerkId, clerkUserId));
    void sendPush({
      token: recipient.expoPushToken,
      title: `🎬 ${sender?.username ?? "Someone"}`,
      body: replyToFilmTitle ? `${content} (re: "${replyToFilmTitle}")` : content,
      screen: `/inbox/${clerkUserId}`,
    });
  }

  res.status(201).json({
    type: "message",
    id: inserted.id,
    fromUserId: inserted.fromUserId,
    toUserId: inserted.toUserId,
    createdAt: inserted.createdAt,
    tmdbId: null,
    mediaType: null,
    filmTitle: null,
    posterUrl: null,
    isRead: inserted.isRead,
    content: inserted.content,
    replyToNotificationId: inserted.replyToNotificationId,
    replyToFilmTitle,
  });
});

export default router;
