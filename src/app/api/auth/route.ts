import { NextRequest, NextResponse } from "next/server";
import { SESSION_TTL_MS, type SessionPayload } from "@/lib/session";
import { safeEqual } from "@/lib/crypto";
import { BOOTSTRAP_AGENCY_ID, type User } from "@/db/schema";
import { rateLimit, clientIp } from "@/lib/rate-limit";
import * as audit from "@/lib/audit";
import {
  verifyCredentials,
  touchLastLogin,
  getUserByEmail,
  countActivatedOperators,
} from "@/lib/users";
import { startChallenge, type StartResult } from "@/lib/two-step";
import { payloadForUser, sessionResponse } from "@/lib/login-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The identity-less session, now reachable ONLY on a first run.
 *
 * ⚠️ It has no database row, so `getSessionUser` returns it unchecked: no
 * demotion, deactivation or grant revocation can touch it, and every action it
 * takes is attributed to nobody. That is why the only remaining path to it is
 * an empty `users` table — where there is genuinely nothing to bind to and no
 * way to create the first account without getting in — and why it expires in
 * hours (`BOOTSTRAP_SESSION_TTL_MS`) rather than in thirty days.
 *
 * Pinned to the bootstrap agency rather than left tenant-less: an empty tenant
 * would buy nothing while `staff` still means "sees everything", and would
 * break the first-run flow it exists for.
 */
/**
 * A first-run session lasts hours, not a month.
 *
 * It is the one session in the system with no database row behind it, so no
 * demotion or deactivation can reach it and its expiry is the only control
 * over how long it exists. Long enough to create a real account, and no longer.
 */
const BOOTSTRAP_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * A sign-in that skipped the emailed code because email was broken lasts
 * hours, not a month: once email works again, the next sign-in passes a code.
 */
const PASSWORD_ONLY_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * The account the shared password acts as, if one is named and usable.
 *
 * `DASHBOARD_BOOTSTRAP_EMAIL` is how an operator keeps the shared password
 * working after real accounts exist — it stops being an anonymous skeleton key
 * and becomes a second credential for a named, revocable, auditable person.
 * Disabling that user turns the shared password off.
 */
async function bootstrapUser() {
  const email = process.env.DASHBOARD_BOOTSTRAP_EMAIL?.trim();
  if (!email) return null;
  const user = await getUserByEmail(email);
  // A disabled account must not be reachable through the side door either.
  return user && user.status === "active" ? user : null;
}

const SHARED_BOOTSTRAP = {
  agencyId: BOOTSTRAP_AGENCY_ID,
  role: "staff",
  slugs: [],
} as const satisfies Omit<SessionPayload, "userId">;

export async function POST(req: NextRequest) {
  const ctx = audit.requestContext(req);

  // Throttle before any comparison so credentials aren't brute-forceable.
  const limit = rateLimit(`auth:${clientIp(req)}`, 8, 60_000);
  if (!limit.ok) {
    void audit.record({
      action: "auth.rate_limited",
      targetType: "session",
      ...ctx,
    });
    return NextResponse.json(
      { ok: false, error: "Too many attempts. Try again shortly." },
      {
        status: 429,
        headers: {
          "Retry-After": String(Math.ceil(limit.retryAfterMs / 1000)),
        },
      },
    );
  }

  const body = await req.json().catch(() => null);
  const email = typeof body?.email === "string" ? body.email.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";

  let payload: SessionPayload | null = null;
  let auditMeta: Record<string, unknown> = {};
  let sessionTtlMs = SESSION_TTL_MS;

  if (email) {
    // Individual user login.
    const user = await verifyCredentials(email, password);
    if (!user) {
      void audit.record({
        action: "auth.login_failed",
        targetType: "session",
        metadata: { email },
        ...ctx,
      });
      return NextResponse.json(
        { ok: false, error: "Incorrect email or password" },
        { status: 401 },
      );
    }
    /*
     * 🔴 An unproved address cannot hold a session.
     *
     * Sign-up deliberately issues no session, so this is the gate that makes
     * verification mean anything: without it, "confirm your email" is a
     * suggestion and anyone can hold a working account on an address they
     * typo'd or do not own.
     *
     * Existing logins are unaffected — the migration stamps every row that
     * predates self-serve sign-up, because those accounts were created by hand
     * by someone who already knew the person.
     */
    if (!user.emailVerifiedAt) {
      void audit.record({
        action: "auth.login_unverified",
        targetType: "session",
        /*
         * The user is known here even though the login is refused, and their
         * agency should see the attempt — "my new hire cannot get in" is a
         * support question the trail can answer.
         */
        agencyId: user.agencyId,
        metadata: { userId: user.id, email: user.email },
        ...ctx,
      });
      return NextResponse.json(
        {
          ok: false,
          error:
            "Confirm your email address before signing in. Check your inbox for the link we sent.",
          // Lets the login page offer to resend rather than leaving a dead end.
          needsVerification: true,
        },
        { status: 403 },
      );
    }

    /*
     * 🔴 Password proved — not yet a sign-in. The code emailed to the account's
     * address is the second step, and `/api/auth/code` issues the session once
     * it comes back. Every outcome but one returns here.
     */
    const started = await startChallenge(user, { ip: ctx.ip });
    if (started.status !== "unsent") return codeStep(user, started, ctx);

    /*
     * 🔴 The one exception: the code could not be EMAILED because email is
     * broken (no email set up, a refused key or sender, a provider outage, a
     * network failure or a timeout). Nobody is locked out because email is
     * broken, so the password alone signs in — recorded as such, twice over,
     * and for 12 hours only. Caps, wrong codes and expired codes never come
     * here (`startChallenge` checks them before it tries to send), and neither
     * does a provider that is merely busy or out of quota: both can be caused
     * on purpose, so they get "try again" with no session, never a sign-in.
     */
    void audit.record({
      action: "auth.code_failed",
      targetType: "session",
      agencyId: user.agencyId,
      metadata: { userId: user.id, email: user.email, reason: started.reason },
      ...ctx,
    });
    payload = await payloadForUser(user);
    await touchLastLogin(user.id);
    sessionTtlMs = PASSWORD_ONLY_SESSION_TTL_MS;
    auditMeta = {
      userId: user.id,
      email: user.email,
      role: user.role,
      twoStep: false,
      twoStepSkipped: started.reason,
    };
  } else {
    // Shared-password staff bootstrap (no email supplied).
    const expected = process.env.DASHBOARD_PASSWORD;
    if (!expected) {
      if (process.env.NODE_ENV === "production") {
        return NextResponse.json(
          {
            ok: false,
            error: "Authentication is not configured on this server.",
          },
          { status: 503 },
        );
      }
      // Dev convenience: no shared password set → issue a staff session.
      payload = { userId: "shared", ...SHARED_BOOTSTRAP };
    } else if (!safeEqual(password, expected)) {
      void audit.record({
        action: "auth.login_failed",
        targetType: "session",
        ...ctx,
      });
      return NextResponse.json(
        { ok: false, error: "Incorrect password" },
        { status: 401 },
      );
    } else {
      /*
       * 🔴 Leak #11, closed here.
       *
       * The correct password used to mint `userId: "shared"` — a `staff`
       * session with no database row behind it. `getSessionUser` returns that
       * unchecked, so nothing could demote it, deactivate it or revoke it, and
       * it saw every client in the database for thirty days under no name at
       * all. Every action it took was attributed to nobody.
       *
       * Two legitimate uses survive, and neither needs a phantom:
       */
      const bound = await bootstrapUser();
      if (bound) {
        /*
         * 1. Bound to a real account. The shared password becomes a second
         *    credential for a NAMED user, so every database re-check applies,
         *    disabling that user revokes it, and the audit log has somebody in
         *    it. This is what an operator who wants to keep using it sets.
         *
         * 🔴 No emailed code here. Several people sign in with the shared
         *    password, and a code would go to ONE person's inbox — everyone
         *    else locked out, which is what happened when it asked for one.
         */
        payload = await payloadForUser(bound);
        /*
         * 🔴 Not for a login still waiting on its invite.
         *
         * Binding to an unaccepted invite is legitimate — it is the env-only
         * way back in if the door closed before anyone on the team accepted.
         * But stamping `last_login_at` would make the invite stop LOOKING
         * pending (`isPendingInvite`): the Users page would offer "Send
         * password link" instead of "New invite link", `rotateInvite` would
         * refuse it, and the original 7-day link — possibly pasted into the
         * wrong chat — could no longer be killed.
         */
        if (bound.emailVerifiedAt) await touchLastLogin(bound.id);
        auditMeta = { shared: true, boundTo: bound.email, role: bound.role };
      } else if ((await countActivatedOperators()) === 0) {
        /*
         * 2. Genuine first run. There is no account to bind to and no way to
         *    create one without getting in, so the phantom is the only door —
         *    but it closes by itself the moment somebody can sign in with their
         *    own password, and it expires in hours rather than in a month,
         *    because nothing can revoke a session with no row behind it.
         *
         *    🔴 "A team login works", not "a row exists". An unaccepted invite,
         *    a stranger's `/signup`, or a client who set up first used to close
         *    this door too — locking the team out of the only way in. See
         *    `countActivatedOperators`.
         */
        payload = { userId: "shared", ...SHARED_BOOTSTRAP };
        sessionTtlMs = BOOTSTRAP_SESSION_TTL_MS;
        auditMeta = { shared: true, firstRun: true };
      } else {
        void audit.record({
          action: "auth.shared_refused",
          targetType: "session",
          ...ctx,
        });
        return NextResponse.json(
          {
            ok: false,
            error:
              "The shared password is no longer accepted — this deployment has user accounts. " +
              "Sign in with your email, or use \u201cForgot your password?\u201d below.",
          },
          { status: 401 },
        );
      }
    }
  }

  void audit.record({
    action: "auth.login",
    targetType: "session",
    // Stamped from the session, since a login names no client. Failed logins
    // below deliberately carry no tenant — see `audit.ts`.
    agencyId: payload.agencyId || null,
    metadata: auditMeta,
    ...ctx,
  });
  return sessionResponse(payload, sessionTtlMs);
}

/**
 * The password was right and a code is (or already was) on its way, or the
 * account is over a cap. No cookie in any of these — the session is issued by
 * `/api/auth/code`.
 */
function codeStep(
  user: Pick<User, "id" | "email" | "agencyId">,
  started: Exclude<StartResult, { status: "unsent" }>,
  ctx: { ip: string | null; userAgent: string | null },
): NextResponse {
  const who = { userId: user.id, email: user.email };
  if (started.status === "limited") {
    void audit.record({
      action: "auth.code_limited",
      targetType: "session",
      agencyId: user.agencyId,
      metadata: { ...who, reason: started.reason },
      ...ctx,
    });
    return NextResponse.json(
      { ok: false, error: started.error },
      {
        status: 429,
        headers: started.retryAfterMs
          ? { "Retry-After": String(Math.ceil(started.retryAfterMs / 1000)) }
          : undefined,
      },
    );
  }
  if (started.status === "busy") {
    void audit.record({
      action: "auth.code_failed",
      targetType: "session",
      agencyId: user.agencyId,
      metadata: { ...who, reason: started.reason },
      ...ctx,
    });
    return NextResponse.json(
      { ok: false, error: started.error },
      { status: 503, headers: { "Retry-After": String(Math.ceil(started.retryAfterMs / 1000)) } },
    );
  }
  if (started.status === "reused") {
    // Over the email cap with a code already out: no new email, use that one.
    void audit.record({
      action: "auth.code_limited",
      targetType: "session",
      agencyId: user.agencyId,
      metadata: { ...who, reason: "too_many_codes", reused: true },
      ...ctx,
    });
    return NextResponse.json({
      ok: true,
      twoStep: true,
      challengeId: started.challengeId,
      sentTo: started.sentTo,
      reused: true,
    });
  }
  void audit.record({
    action: "auth.code_sent",
    targetType: "session",
    agencyId: user.agencyId,
    metadata: who,
    ...ctx,
  });
  return NextResponse.json({ ok: true, twoStep: true, challengeId: started.challengeId, sentTo: started.sentTo });
}
