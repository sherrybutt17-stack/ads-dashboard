import { NextRequest, NextResponse } from "next/server";
import { SESSION_TTL_MS } from "@/lib/session";
import { rateLimit, clientIp } from "@/lib/rate-limit";
import * as audit from "@/lib/audit";
import { touchLastLogin } from "@/lib/users";
import { resendChallenge, verifyChallenge, type AccountRef } from "@/lib/two-step";
import { payloadForUser, sessionResponse } from "@/lib/login-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Step two of signing in: the emailed code. Public by necessity — it is what
 * issues the session — so the challenge id from step one plus the code ARE the
 * credential. Body: `{ challengeId, code }`, or `{ challengeId, resend: true }`.
 *
 * Every refusal that concerns a known account is audited under that account
 * and its agency, so a code attack shows up on the trail of the person under
 * attack — not as anonymous noise.
 */
export async function POST(req: NextRequest) {
  const ctx = audit.requestContext(req);

  // On top of the per-code and per-account caps (`lib/two-step.ts`).
  const limit = rateLimit(`auth-code:${clientIp(req)}`, 20, 60_000);
  if (!limit.ok) {
    return NextResponse.json(
      { ok: false, error: "Too many attempts. Try again shortly." },
      { status: 429, headers: retryAfter(limit.retryAfterMs) },
    );
  }

  const body = await req.json().catch(() => null);
  const challengeId = typeof body?.challengeId === "string" ? body.challengeId : "";

  /** One audit row about the account a result concerns, when it is known. */
  const note = (action: string, account: AccountRef | null, metadata: Record<string, unknown>) =>
    void audit.record({
      action,
      targetType: "session",
      agencyId: account?.agencyId ?? null,
      metadata: account ? { userId: account.userId, email: account.email, ...metadata } : metadata,
      ...ctx,
    });

  if (body?.resend === true) {
    const again = await resendChallenge(challengeId, ctx.ip);
    switch (again.status) {
      case "sent":
        note("auth.code_resent", again.account, {});
        return NextResponse.json({ ok: true, challengeId: again.challengeId, sentTo: again.sentTo });
      case "dead":
        return NextResponse.json({ ok: false, error: again.error, restart: true }, { status: 400 });
      case "wait":
        return NextResponse.json(
          { ok: false, error: again.error },
          { status: 429, headers: retryAfter(again.retryAfterMs) },
        );
      case "limited":
        note("auth.code_limited", again.account, { reason: again.reason, resend: true });
        return NextResponse.json(
          // Over the wrong-code cap nothing more can be done with this sign-in.
          { ok: false, error: again.error, restart: again.reason === "too_many_wrong" || undefined },
          { status: 429, headers: retryAfter(again.retryAfterMs) },
        );
      case "unsent":
        // 🔴 No fail-open on a resend: the code already sent still works.
        note("auth.code_failed", again.account, { reason: again.reason, resend: true });
        return NextResponse.json({ ok: false, error: again.error }, { status: 503 });
    }
  }

  const code = typeof body?.code === "string" ? body.code : "";
  const result = await verifyChallenge(challengeId, code);
  if (result.status === "limited") {
    note("auth.code_limited", result.account, { reason: "too_many_wrong" });
    return NextResponse.json({ ok: false, error: result.error, restart: true }, { status: 429 });
  }
  if (result.status !== "ok") {
    const restart = result.status === "dead" || (result.status === "wrong" && result.restart);
    note("auth.code_wrong", "account" in result ? result.account : null, { restart });
    return NextResponse.json(
      { ok: false, error: result.error, restart: restart || undefined },
      { status: 401 },
    );
  }

  // `verifyChallenge` re-read the account, so it is active and its password unchanged.
  const user = result.user;
  /*
   * 🔴 Never for a login still waiting on its invite: stamping `last_login_at`
   * would make the invite stop looking pending, so its link could no longer be
   * replaced. The password step refuses an unconfirmed address before any code
   * is sent, so this is the backstop, not the rule.
   */
  if (user.emailVerifiedAt) await touchLastLogin(user.id);

  const payload = await payloadForUser(user);
  void audit.record({
    action: "auth.login",
    targetType: "session",
    agencyId: payload.agencyId || null,
    metadata: { userId: user.id, email: user.email, role: user.role, twoStep: true },
    ...ctx,
  });
  return sessionResponse(payload, SESSION_TTL_MS);
}

function retryAfter(ms: number | null): Record<string, string> | undefined {
  return ms && ms > 0 ? { "Retry-After": String(Math.ceil(ms / 1000)) } : undefined;
}
