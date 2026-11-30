import { Router, type IRouter } from "express";
import { eq } from "drizzle-orm";
import { db, feedbackTable, usersTable } from "@workspace/db";
import { SubmitFeedbackBody, SubmitFeedbackResponse } from "@workspace/api-zod";
import { requireAuth, type AuthedRequest } from "../middlewares/requireAuth";
import { sendFeedbackEmail } from "../lib/email";

const router: IRouter = Router();

// ── POST /feedback ─────────────────────────────────────────────────────────────
// Always saved to the database first — the email notification is best-effort
// on top of that, so a submission is never lost even if it can't be sent.

router.post("/feedback", requireAuth, async (req, res): Promise<void> => {
  const { clerkUserId } = req as AuthedRequest;

  const body = SubmitFeedbackBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  // The username as well as the email. An email alone does not always
  // say who somebody is -- a role address, or the account made for the
  // store reviewers, collides with the inbox this notification lands in.
  const [user] = await db
    .select({ email: usersTable.email, username: usersTable.username })
    .from(usersTable)
    .where(eq(usersTable.clerkId, clerkUserId));

  const userEmail = user?.email ?? "unknown";

  const [inserted] = await db
    .insert(feedbackTable)
    .values({ userId: clerkUserId, userEmail, message: body.data.message })
    .returning();

  // Best-effort, and the row above is already saved, so a mail failure
  // loses nothing. sendEmail never throws; the catch is belt and braces
  // against anything upstream of it.
  void sendFeedbackEmail({
    fromUserEmail: userEmail,
    fromUsername: user?.username ?? null,
    fromClerkId: clerkUserId,
    message: body.data.message,
  }).catch((err) => console.warn("[feedback] notification email failed", err));

  res.status(201).json(
    SubmitFeedbackResponse.parse({ id: inserted.id, createdAt: inserted.createdAt })
  );
});

export default router;
