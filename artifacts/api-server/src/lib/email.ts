import { logger } from "./logger";

/**
 * Where feedback and report notifications go, and who they come from.
 *
 * Both are environment-overridable because they have to change together.
 * Resend will only send FROM its shared onboarding@resend.dev address TO the
 * address that owns the Resend account — so with no verified sending domain,
 * the defaults below are the only pair that actually delivers. Pointing the
 * recipient at a domain address before verifying that domain in Resend gets
 * the mail rejected, and since sendEmail deliberately never throws, it fails
 * silently: feedback keeps saving to the database and simply never reaches
 * anyone.
 *
 * Once film-locker.com is verified in Resend, set both in Railway:
 *   FEEDBACK_EMAIL_TO=hello@film-locker.com
 *   FEEDBACK_EMAIL_FROM=Film Locker <noreply@film-locker.com>
 */
const RECIPIENT = process.env["FEEDBACK_EMAIL_TO"] ?? "jakepltanner@gmail.com";
const SENDER = process.env["FEEDBACK_EMAIL_FROM"] ?? "Film Locker <onboarding@resend.dev>";

/**
 * Sends one email via Resend's REST API (no SDK needed — it's one POST
 * request). Requires RESEND_API_KEY. Never throws — the caller has already
 * saved whatever this notifies about to the database, so an email failure
 * here should never fail the request.
 */
async function sendEmail(opts: { subject: string; text: string; replyTo?: string }): Promise<void> {
  const apiKey = process.env["RESEND_API_KEY"];
  if (!apiKey) {
    logger.warn({ subject: opts.subject }, "RESEND_API_KEY not set — saved but no email sent");
    return;
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: SENDER,
        to: [RECIPIENT],
        ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
        subject: opts.subject,
        text: opts.text,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      logger.error({ status: res.status, body }, "Resend email failed");
    }
  } catch (err) {
    logger.error({ err }, "Resend email request failed");
  }
}

/**
 * Who wrote in, and what they said.
 *
 * The username leads, with the email after it, because the email on its
 * own turned out to be a weak way to tell people apart. The account made
 * for the App Store and Play reviewers uses the support address, so its
 * feedback arrived titled "feedback from hello@film-locker.com" into the
 * hello@film-locker.com inbox and read as though the mailbox had written
 * to itself. Any shared or role address does the same.
 *
 * The Clerk id goes in the body rather than the subject: it is what
 * read-feedback.mjs and the database are keyed on, so it is the thing to
 * search for when following something up, but it is unreadable and has no
 * business in a subject line.
 */
export function sendFeedbackEmail(opts: {
  fromUserEmail: string;
  fromUsername: string | null;
  fromClerkId: string;
  message: string;
}): Promise<void> {
  const who = opts.fromUsername ? `@${opts.fromUsername}` : opts.fromUserEmail;
  const lines = [
    `From: ${opts.fromUsername ? `@${opts.fromUsername} <${opts.fromUserEmail}>` : opts.fromUserEmail}`,
    `Account: ${opts.fromClerkId}`,
    "",
    opts.message,
  ];
  return sendEmail({
    subject: `Film Locker feedback from ${who}`,
    text: lines.join("\n"),
    replyTo: opts.fromUserEmail,
  });
}

export function sendReportEmail(opts: {
  reporterEmail: string;
  reportedUserEmail: string;
  reason: string;
  commentSnapshot?: string | null;
}): Promise<void> {
  const lines = [
    `Reported user: ${opts.reportedUserEmail}`,
    `Reported by: ${opts.reporterEmail}`,
    `Reason: ${opts.reason}`,
    ...(opts.commentSnapshot ? [`Reported comment: "${opts.commentSnapshot}"`] : []),
  ];
  return sendEmail({
    subject: `Film Locker report: ${opts.reportedUserEmail}`,
    text: lines.join("\n"),
    replyTo: opts.reporterEmail,
  });
}
