-- Likes on film comments.
--
-- A row per (comment, liker), rather than a counter on film_comments: a
-- counter cannot answer "have I liked this one", which every comment in
-- the list has to show, and it drifts the first time an increment lands
-- without its decrement. The count is a COUNT, and the unique index is
-- what stops one person liking the same comment twice however many times
-- the button is pressed.
--
-- No foreign key to film_comments, matching every other table here: Clerk
-- ids are plain text columns throughout and nothing in this schema uses
-- referential integrity. Deleting a comment therefore has to delete its
-- likes, which DELETE /films/:tmdbId/comments/:id now does.
CREATE TABLE IF NOT EXISTS "film_comment_likes" (
  "id" serial PRIMARY KEY NOT NULL,
  "comment_id" integer NOT NULL,
  "user_id" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- One like per person per comment. ON CONFLICT DO NOTHING on the insert
-- leans on this, so a double tap is a no-op rather than a second row.
CREATE UNIQUE INDEX IF NOT EXISTS "film_comment_likes_comment_user_idx"
  ON "film_comment_likes" ("comment_id", "user_id");
--> statement-breakpoint
-- The read is always "every like for these comment ids", so the count and
-- the did-I-like-it lookup both want this leading column.
CREATE INDEX IF NOT EXISTS "film_comment_likes_comment_idx"
  ON "film_comment_likes" ("comment_id");
