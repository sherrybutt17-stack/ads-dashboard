import { NextRequest, NextResponse } from "next/server";
import { verispendMode, verispendWebhookSecret } from "@/lib/verispend/config";
import { verifyStripeSignature } from "@/lib/verispend/signature";
import { handleStripeEvent } from "@/lib/verispend/webhook";
import type { VsEvent } from "@/lib/verispend/stripe";

/**
 * Stripe's webhook for Verispend billing.
 *
 * Public by necessity (Stripe cannot present a session; `/api/webhooks/` is a
 * public subtree in `src/proxy.ts`), so the signature is the credential:
 *
 *   1. the RAW body is read before anything parses it — the HMAC covers the
 *      exact bytes Stripe sent;
 *   2. `Stripe-Signature` is checked against VERISPEND_STRIPE_WEBHOOK_SECRET
 *      (v1 only, 5-minute tolerance). A bad or missing one is a 400 and nothing
 *      is written;
 *   3. an event from the other mode (a live event while the key is a test key,
 *      or the reverse) is answered 200 and ignored;
 *   4. the event is claimed by id, so a repeat delivery does nothing, and only
 *      its ids are used — every state is re-read from Stripe.
 *
 * 🔴 Unlike the GoHighLevel receivers, a processing failure answers 500 (the
 * claim is released first), so Stripe delivers the event again. Nothing here
 * is lost by retrying: the handler re-reads Stripe each time.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

function isEvent(v: unknown): v is VsEvent {
  if (!v || typeof v !== "object") return false;
  const e = v as Record<string, unknown>;
  const data = e.data as Record<string, unknown> | undefined;
  const object = data?.object as Record<string, unknown> | undefined;
  return (
    typeof e.id === "string" &&
    e.id.length > 0 &&
    typeof e.type === "string" &&
    typeof e.livemode === "boolean" &&
    typeof object?.id === "string"
  );
}

export async function POST(req: NextRequest) {
  const secret = verispendWebhookSecret();
  const mode = verispendMode();
  if (!secret || !mode) {
    // Not switched on yet: Stripe keeps the event and tries again later.
    return NextResponse.json({ error: "Billing isn't configured." }, { status: 503 });
  }

  const raw = await req.text();
  const check = verifyStripeSignature(raw, req.headers.get("stripe-signature"), secret);
  if (!check.ok) {
    return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
  }

  let event: unknown;
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }
  if (!isEvent(event)) return NextResponse.json({ error: "Not a Stripe event." }, { status: 400 });

  if (event.livemode !== (mode === "live")) {
    return NextResponse.json({ received: true, outcome: "ignored" });
  }

  try {
    const { outcome } = await handleStripeEvent(event);
    return NextResponse.json({ received: true, outcome });
  } catch (err) {
    console.error(`[verispend] Stripe event ${event.id} (${event.type}) failed; Stripe will retry:`, err);
    return NextResponse.json({ error: "Processing failed." }, { status: 500 });
  }
}
