import {
  pgTable,
  real,
  text,
  serial,
  integer,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { usersTable } from "./users";

export const filmCommunityRatingsTable = pgTable(
  "film_community_ratings",
  {
    id: serial("id").primaryKey(),
    userId: text("user_id").notNull(), // Clerk user ID
    tmdbId: integer("tmdb_id").notNull(),
    // Real, in half-star steps, for the same reason movies.rating is: the
    // stars that write here offer ten positions, not five. This column was
    // left behind when that one was widened in 0013, so a half-star public
    // rating was rejected by the integer check while the identical control
    // one section below accepted it.
    rating: real("rating").notNull(), // 0.5–5, in steps of 0.5
  /**
     * "movie" or "tv".
     *
     * TMDB numbers films and series in separate sequences, so a tmdb_id alone
     * does not identify a title — movie 1399 and series 1399 are different
     * things. Every uniqueness rule that mentions tmdb_id therefore mentions
     * this too.
     *
     * Defaulted to "movie" because every row written before TV existed is
     * one, which is also what makes the column safe to add to live tables.
     */
    mediaType: text("media_type").notNull().default("movie"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("community_ratings_user_tmdb_media_unique").on(
      table.userId,
      table.tmdbId,
      table.mediaType
    ),
  ]
);

export const filmCommentsTable = pgTable("film_comments", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(), // Clerk user ID
  tmdbId: integer("tmdb_id").notNull(),
  body: text("body").notNull(),
  /**
   * "movie" or "tv".
   *
   * TMDB numbers films and series in separate sequences, so a tmdb_id alone
   * does not identify a title — movie 1399 and series 1399 are different
   * things. Every uniqueness rule that mentions tmdb_id therefore mentions
   * this too.
   *
   * Defaulted to "movie" because every row written before TV existed is
   * one, which is also what makes the column safe to add to live tables.
   */
  mediaType: text("media_type").notNull().default("movie"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * One row per person per comment they have liked.
 *
 * A row rather than a counter on film_comments. A counter cannot answer
 * "have I liked this one", which every comment in a list has to show, and
 * it drifts the first time an increment lands without its decrement. The
 * count is a COUNT; the unique index is what makes a double tap a no-op.
 *
 * No foreign key, in keeping with the rest of this schema — Clerk ids are
 * plain text columns and nothing here uses referential integrity. So
 * deleting a comment has to delete its likes explicitly, which the DELETE
 * route does.
 */
export const filmCommentLikesTable = pgTable(
  "film_comment_likes",
  {
    id: serial("id").primaryKey(),
    commentId: integer("comment_id").notNull(),
    userId: text("user_id").notNull(), // Clerk user ID
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    commentUser: uniqueIndex("film_comment_likes_comment_user_idx").on(
      t.commentId,
      t.userId
    ),
  })
);

export type FilmCommunityRating =
  typeof filmCommunityRatingsTable.$inferSelect;
export type FilmComment = typeof filmCommentsTable.$inferSelect;
export type FilmCommentLike = typeof filmCommentLikesTable.$inferSelect;
