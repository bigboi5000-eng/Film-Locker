/**
 * Prints the feedback people have sent, newest first, with who sent it.
 *
 * The sender was never missing. POST /feedback stores the submitter's Clerk
 * id and a snapshot of their email alongside the message, and the
 * notification email puts that address in the subject line and in
 * reply-to. What has been missing is a way to READ any of it without a
 * mail client: there is no admin screen, so if the email does not arrive
 * the feedback is invisible even though it is safely in the database.
 *
 * And it may well not arrive. sendEmail deliberately never throws -- the
 * submission is already saved by then, so a mail failure must not fail the
 * request -- which means a missing RESEND_API_KEY, an unverified sending
 * domain, or a spam filter all look exactly like nobody having sent
 * anything. See the note at the top of lib/email.ts: with no verified
 * domain, Resend will only deliver from its shared onboarding address to
 * the address that owns the Resend account, so any other recipient is
 * rejected and silently dropped.
 *
 * This reads the table directly and is therefore the answer to "did it
 * save" and "who sent it" regardless of what email did.
 *
 * Two names per sender, deliberately. `userEmail` is the snapshot taken
 * when they pressed send, which is what the email you received would have
 * said; the joined row is who they are now. They differ if somebody has
 * changed their email, and the join is empty if the account has since been
 * deleted -- in which case the snapshot is the only record left of who it
 * was, which is the reason for storing it.
 *
 * Run it where DATABASE_URL is set, which means the deployed container.
 * Bundled by the build, so plain node runs it:
 *
 *   node dist/scripts/read-feedback.mjs           # the last 20
 *   node dist/scripts/read-feedback.mjs 100       # the last 100
 */
import { desc, eq } from "drizzle-orm";
import { db, feedbackTable, usersTable } from "@workspace/db";

/** How many to show, from the first argument. */
function requestedLimit(): number {
  const raw = process.argv[2];
  if (raw === undefined) return 20;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`"${raw}" is not a count. Pass a positive whole number, or nothing for 20.`);
    process.exit(1);
  }
  return n;
}

async function main(): Promise<void> {
  const limit = requestedLimit();

  // leftJoin, not innerJoin: feedback from somebody who has since deleted
  // their account is exactly the feedback you least want to lose.
  const rows = await db
    .select({
      id: feedbackTable.id,
      createdAt: feedbackTable.createdAt,
      message: feedbackTable.message,
      sentByEmail: feedbackTable.userEmail,
      clerkId: feedbackTable.userId,
      currentEmail: usersTable.email,
      username: usersTable.username,
    })
    .from(feedbackTable)
    .leftJoin(usersTable, eq(usersTable.clerkId, feedbackTable.userId))
    .orderBy(desc(feedbackTable.createdAt))
    .limit(limit);

  if (rows.length === 0) {
    console.log("No feedback has been submitted.");
    return;
  }

  console.log(`${rows.length} most recent, newest first:\n`);

  for (const r of rows) {
    const when = r.createdAt.toISOString().replace("T", " ").slice(0, 16);
    // The account is gone when the join found nothing.
    const stillHere = r.currentEmail !== null;
    const changedEmail = stillHere && r.currentEmail !== r.sentByEmail;

    const who = [
      r.username ? `@${r.username}` : null,
      r.sentByEmail,
      changedEmail ? `(now ${r.currentEmail})` : null,
      stillHere ? null : "(account since deleted)",
    ]
      .filter(Boolean)
      .join(" ");

    console.log(`#${r.id}  ${when}  ${who}`);
    // Indented so a multi-line message stays visibly one message.
    for (const line of r.message.split("\n")) console.log(`      ${line}`);
    console.log(`      clerk id: ${r.clerkId}`);
    console.log();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
