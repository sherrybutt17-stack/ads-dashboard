import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser, isAgencyOperator } from "@/lib/auth";
import { ownAgencyDenied } from "@/lib/user-access";
import { rateLimit } from "@/lib/rate-limit";
import * as audit from "@/lib/audit";
import { verispendConfigured } from "@/lib/verispend/config";
import { getAgencyBilling } from "@/lib/verispend/store";
import { billingFlowFailure, openPortal } from "@/lib/verispend/start";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * "Manage billing": a Stripe Customer Portal session for the agency's own
 * customer, optionally straight into adding a card or changing plan. Answers
 * the portal URL, which the browser then navigates to.
 *
 * Only an `agency` login of an agency on Verispend billing (one with an
 * `agency_billing` row). Every other agency gets a 404 before anything reaches
 * Stripe.
 */

const Body = z
  .object({ flow: z.enum(["payment_method_update", "subscription_update"]).optional() })
  .strict();

export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const refused = ownAgencyDenied(session, "change billing");
  if (refused) return refused;
  if (session!.role !== "agency" || !session!.agencyId) {
    return NextResponse.json({ error: "Billing is for agency logins." }, { status: 403 });
  }
  if (!verispendConfigured()) {
    return NextResponse.json({ error: "Billing isn't switched on yet." }, { status: 501 });
  }
  const gate = rateLimit(`verispend:${session!.agencyId}`, 10, 10 * 60_000);
  if (!gate.ok) {
    return NextResponse.json(
      { error: "Too many tries just now. Try again in a few minutes." },
      { status: 429, headers: { "Retry-After": String(Math.ceil(gate.retryAfterMs / 1000)) } },
    );
  }
  const row = await getAgencyBilling(session!.agencyId);
  if (!row) return NextResponse.json({ error: "Billing isn't set up for this agency." }, { status: 404 });

  // No body at all is the plain portal.
  const raw = await req.text().catch(() => "");
  let body: unknown = {};
  if (raw.trim()) {
    try {
      body = JSON.parse(raw);
    } catch {
      return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    }
  }
  const parsed = Body.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });

  try {
    const { url } = await openPortal({
      agencyId: session!.agencyId,
      flow: parsed.data.flow,
      ctx: audit.requestContext(req),
    });
    return NextResponse.json({ ok: true, url });
  } catch (err) {
    return billingFlowFailure(err, "opening the billing portal", "Stripe didn't answer. Try again in a minute.");
  }
}
