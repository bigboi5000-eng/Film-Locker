/**
 * clerkErrors.ts
 *
 * Pulls the human-readable reason out of a Clerk failure.
 *
 * Clerk's API errors carry a short `message` and a much more useful
 * `longMessage` that names the actual problem — "the redirect url ... does
 * not match an authorized redirect URI for this instance", say. Both were
 * being swallowed in favour of a generic "Please try again", which turned a
 * one-glance configuration error into a blind hunt: the app said only that
 * sign-in had failed, while Clerk had been explicit about why the whole time.
 */
import { isClerkAPIResponseError } from '@clerk/expo';

export function clerkErrorMessage(err: unknown): string | undefined {
  if (isClerkAPIResponseError(err)) {
    const first = err.errors?.[0];
    return first?.longMessage || first?.message;
  }
  if (err instanceof Error && err.message) return err.message;
  return undefined;
}

/**
 * The reason Clerk gave that NO field slot is going to show.
 *
 * Clerk's `useSignIn()` / `useSignUp()` hand back `{ fields, global, raw }`,
 * and the auth screens render only `fields`. Two whole categories of failure
 * therefore reached nobody:
 *
 *  - **Global errors.** Anything with no `paramName` — a network failure, an
 *    already-live session, a rate limit — is put in `global` and in nothing
 *    else. There was no element on either screen bound to it.
 *  - **Field errors for fields that screen has no slot for.** clerk-js builds
 *    `fields` from a fixed skeleton (`identifier`, `password`, `code` for
 *    sign-in) and drops anything whose `paramName` is not one of its keys —
 *    into `raw`, which was likewise rendered nowhere.
 *
 * Worse, the two are not alternatives: clerk-js fills `global` only when NOT
 * ONE error in the batch carries a `paramName`. So a batch holding one
 * recognised field error and one unrecognised leaves `global` empty and the
 * second error invisible, which is the shape that is hardest to notice.
 *
 * Returns undefined when every error is already on screen under its field,
 * so a caller can render this beside the fields without saying anything
 * twice.
 */
export function clerkUnshownMessage(errors: unknown): string | undefined {
  if (!errors || typeof errors !== 'object') return undefined;
  const e = errors as {
    fields?: Record<string, unknown> | null;
    global?: unknown[] | null;
    raw?: unknown[] | null;
  };

  const text = (v: unknown): string | undefined => {
    if (!v || typeof v !== 'object') return undefined;
    const o = v as { longMessage?: unknown; message?: unknown };
    const long = typeof o.longMessage === 'string' ? o.longMessage : undefined;
    const short = typeof o.message === 'string' ? o.message : undefined;
    return long || short;
  };

  const first = e.global?.map(text).find(Boolean);
  if (first) return first;

  // Nothing global. Anything in `raw` that did not land in a field slot is
  // being shown by nobody — compare on code and paramName rather than
  // identity, so a copy made anywhere along the way is still matched.
  const shown = new Set(
    Object.values(e.fields ?? {})
      .filter(Boolean)
      .map((f) => {
        const o = f as { code?: unknown; meta?: { paramName?: unknown } };
        return `${String(o.code)}:${String(o.meta?.paramName)}`;
      }),
  );

  for (const r of e.raw ?? []) {
    if (!r || typeof r !== 'object') continue;
    const o = r as { code?: unknown; meta?: { paramName?: unknown } };
    if (shown.has(`${String(o.code)}:${String(o.meta?.paramName)}`)) continue;
    const t = text(r);
    if (t) return t;
  }

  return undefined;
}
