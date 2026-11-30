import { NextRequest, NextResponse } from "next/server";
import { randomBytes, createHmac } from "node:crypto";
import { getSessionUser, isAgencyOperator, isSuperadmin } from "@/lib/auth";
import { getClientByIdForSession } from "@/lib/clients";
import { platformCan } from "@/lib/platform-roles";
import {
  buildTiktokAuthorizeUrl,
  isTiktokConnectConfigured,
} from "@/lib/tiktok/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const TIKTOK_STATE_COOKIE = "tiktok_oauth_state";

/**
 * Start the "Continue with TikTok" flow.
 *
 * `state` carries the client id this connection will bind to, HMAC-signed so a
 * tampered value cannot attach someone's advertisers to another tenant, plus a
 * nonce echoed in a short-lived cookie — the CSRF defence. Identical in shape to
 * the Meta and Google authorize routes, deliberately: three OAuth flows that
 * verify state three different ways is how one of them ends up verifying it
 * wrongly.
 *
 * Staff-only. `clientId` is caller-supplied, so a client-role user could
 * otherwise start a flow that rebinds another tenant's advertisers on callback.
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
  if (!isTiktokConnectConfigured()) {
    return NextResponse.json(
      {
        error:
          "TikTok connect is not configured. Set TIKTOK_APP_ID and TIKTOK_APP_SECRET.",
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

  const nonce = randomBytes(16).toString("hex");
  const payload = `${clientId}.${nonce}`;
  const sig = createHmac("sha256", process.env.TIKTOK_APP_SECRET!)
    .update(payload)
    .digest("hex")
    .slice(0, 32);
  const state = `${payload}.${sig}`;

  const res = NextResponse.redirect(buildTiktokAuthorizeUrl(state));
  res.cookies.set(TIKTOK_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    /*
     * 🔴 Fifteen minutes, where Meta and Google get ten.
     *
     * TikTok emails the advertiser a verification code partway through
     * authorization and will not proceed until it is typed in. That is a trip to
     * another application, and a ten-minute cookie would expire mid-flow — the
     * operator would come back having done everything right and be told the
     * sign-in could not be verified.
     */
    maxAge: 900,
  });
  return res;
}
