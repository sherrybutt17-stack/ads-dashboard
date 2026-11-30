import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser, isAgencyOperator } from "@/lib/auth";
import { ownAgencyDenied } from "@/lib/user-access";
import { rateLimit } from "@/lib/rate-limit";
import * as audit from "@/lib/audit";
import { verispendConfigured } from "@/lib/verispend/config";
import { getAgencyBilling } from "@/lib/verispend/store";
import { billingFlowFailure, startCheckout } from "@/lib/verispend/start";
import { VERISPEND_PLAN_IDS } from "@/lib/verispend/verispend-shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Buy now: opens a Stripe-hosted Checkout and answers its URL, which the
 * browser then navigates to. The card is entered on Stripe's page, never here;
 * nothing is charged today, and the first bill is on the next 1st.
 *
 * Only an `agency` login of an agency on Verispend billing (one with an
 * `agency_billing` row). Every other agency gets a 404 before anything reaches
 * Stripe.
 */

const Body = z.object({ plan: z.enum(VERISPEND_PLAN_IDS) }).strict();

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

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Choose a plan." }, { status: 400 });

  try {
    const { url } = await startCheckout({
      agencyId: session!.agencyId,
      userId: session!.userId,
      plan: parsed.data.plan,
      ctx: audit.requestContext(req),
    });
    return NextResponse.json({ ok: true, url });
  } catch (err) {
    return billingFlowFailure(err, "opening Checkout");
  }
}
