import { NextRequest, NextResponse } from "next/server";
import { safeEqual } from "@/lib/crypto";
import { verispendConfigured, verispendMode } from "@/lib/verispend/config";
import { pruneStripeEvents } from "@/lib/verispend/store";
import { syncAllQuantities } from "@/lib/verispend/sync";

/**
 * Verispend's daily safety net: every self-serve agency's Stripe quantity set
 * to its non-archived client accounts (and its row refreshed from Stripe), so
 * the bill on the 1st matches the dashboard. The clients routes already sync
 * on every change; this catches anything they missed.
 *
 * Vercel runs it daily at 22:xx UTC — before the 00:00 UTC bill on the 1st —
 * and the reconcile workflow calls it too. Safe at any cadence: a quantity is
 * changed only when the count moved, and never with proration.
 *
 * 🔴 Never Reflexion's subscription. It reads only the subscriptions stored in
 * `agency_billing`, with the Verispend key, and checks each one's
 * `verispend_agency_id` before writing. Reflexion's own cron is
 * `/api/cron/billing`, with its own key and code, and is not touched.
 *
 * The answer carries one `{ status }` per agency and nothing else: the
 * workflow's log is public. Which subscription failed, and why, is in the
 * function log. A failure fails the call (502) only with a LIVE key — a
 * sandbox hiccup in test mode is logged and answered 200, so it never turns
 * the public reconcile run red.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Stripe stops retrying an event after 3 days; a month of ids is plenty. */
const KEEP_EVENTS_DAYS = 30;

export async function GET(req: NextRequest) {
  const auth = req.headers.get("authorization") ?? "";
  const bearer = auth.replace(/^Bearer\s+/i, "");
  const secret = process.env.CRON_SECRET;
  if (!secret || !safeEqual(bearer, secret)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  if (!verispendConfigured()) {
    return NextResponse.json({ ok: true, skipped: "verispend not configured", deferred: 0, results: [] });
  }

  const results = await syncAllQuantities();
  const failed = results.filter((r) => r.status === "failed");
  if (failed.length > 0) {
    console.error("[verispend] subscriptions not synced:", failed);
  }

  await pruneStripeEvents(KEEP_EVENTS_DAYS).catch((err) =>
    console.error("[verispend] pruning old Stripe events failed:", err),
  );

  const live = verispendMode() === "live";
  return NextResponse.json(
    { ok: failed.length === 0, deferred: 0, results: results.map((r) => ({ status: r.status })) },
    { status: failed.length > 0 && live ? 502 : 200 },
  );
}
