import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAgencyOperator, isSuperadmin } from "@/lib/auth";
import { getClientByIdForSession } from "@/lib/clients";
import { platformCan } from "@/lib/platform-roles";
import { buildMetaAuthorizeUrl, isMetaConnectConfigured } from "@/lib/meta/oauth";
import { signMetaState } from "@/lib/meta/oauth-state";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const META_STATE_COOKIE = "meta_oauth_state";

/**
 * Start the "Continue with Facebook" flow — or, with `flow=renew`, "Renew all
 * Facebook sign-ins", which replaces the expiring sign-in on every ad account
 * of the client's agency that the Facebook login can reach (`lib/meta/renew.ts`).
 *
 * `state` carries the client id this connection will bind to and the flow,
 * HMAC-signed so a tampered value cannot attach someone's ad accounts to
 * another tenant or turn a connect into a renewal, plus a nonce echoed in a
 * short-lived cookie — the CSRF defence. See `lib/meta/oauth-state.ts`.
 *
 * Staff-only. `clientId` is caller-supplied, so a client-role user could
 * otherwise start a flow that rebinds another tenant's accounts on callback.
 * A renewal is bound the same way: the client must be one this login may see,
 * and every client of that agency is too — an agency login sees its whole
 * agency, and a platform member limited to some agencies only those agencies.
 */
export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  /*
   * 🔴 Starting a flow rewires the client when it comes back, so it is a write
   * however it arrives (a GET, from a link). A platform role that can't change
   * clients is refused here, before anything is signed.
   */
  if (isSuperadmin(session) && !platformCan(session, "clients.edit")) {
    return NextResponse.json({ error: "Your role can't change a client's connections." }, { status: 403 });
  }
  if (!isMetaConnectConfigured()) {
    return NextResponse.json(
      {
        error:
          "Facebook connect is not configured. Set META_APP_ID and META_APP_SECRET.",
      },
      { status: 500 },
    );
  }

  const clientId = req.nextUrl.searchParams.get("clientId") ?? "";
  if (!clientId) {
    return NextResponse.json({ error: "clientId is required" }, { status: 400 });
  }
  /*
   * 🔴 The client must be one this login may see. The callback trusts the
   * signed state, so a client id signed here is a client the connection will
   * be bound to — an agency login, or a platform member limited to some
   * agencies, must not be able to sign one outside its own. The same 404 for
   * "no such client" and "not yours", as the GoHighLevel flow answers.
   */
  if (!UUID.test(clientId) || !(await getClientByIdForSession(session, clientId))) {
    return NextResponse.json({ error: "Client not found" }, { status: 404 });
  }

  const flow = req.nextUrl.searchParams.get("flow") === "renew" ? "renew" : "connect";
  const state = signMetaState(clientId, flow, process.env.META_APP_SECRET!);

  const res = NextResponse.redirect(buildMetaAuthorizeUrl(state));
  res.cookies.set(META_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    // Long enough to read a consent screen, short enough that an abandoned
    // attempt cannot be completed by someone else at the same machine later.
    maxAge: 600,
  });
  return res;
}
