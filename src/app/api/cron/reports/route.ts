import { NextRequest, NextResponse } from "next/server";
import { inArray } from "drizzle-orm";
import { db } from "@/db";
import { clients } from "@/db/schema";
import { safeEqual } from "@/lib/crypto";
import { emailConfigured } from "@/lib/reports/email";
import { dueSchedules, sendScheduledReport } from "@/lib/reports/send";
import { refreshDomains, type RefreshSummary } from "@/lib/email-domains/refresh";
import { sweepShares, type SweepSummary } from "@/lib/ghl/share-sweep";

/**
 * Scheduled report delivery.
 *
 * ── Safe to call at any cadence ───────────────────────────────────────
 *
 * Same property the Meta reconcile has, and for the same reason: each schedule
 * decides for itself whether its period is complete, whether the client's local
 * send hour has passed, and whether that period has already gone out. Fire this
 * hourly, or twice, or retry a failed run — the second call finds nothing to do.
 * The guarantee is enforced in the database, not here: `report_sends` carries a
 * partial unique index on (client, platform, period) and the row is claimed
 * before the email is sent.
 *
 * ── 🔴 Triggered hourly by Vercel, with GitHub Actions as the backup ───
 *
 * An hourly trigger is what makes per-timezone send hours work at all. This
 * used to run from GitHub Actions alone (reports.yml, "5 * * * *"), whose
 * scheduler started about three of its twenty-four daily runs (Nov–Dec 2026),
 * eight to ten hours apart — so "09:00" meant whenever GitHub next got round
 * to it. Vercel's Hobby plan allows a hundred crons a project, each once a
 * day and fired within its hour, so vercel.json now carries one slot per UTC
 * hour (24), and the workflow stays as the extra trigger. Two triggers in one
 * hour cost nothing: the second finds its period already claimed.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Leave headroom to answer. Unsent schedules stay due and go next run. */
const BUDGET_MS = 240_000;
/** The share of it the sending-domain pass may use. */
const DOMAIN_BUDGET_MS = 15_000;
/** The shared-sub-account repair's share of it. */
const SHARE_SWEEP_BUDGET_MS = 20_000;

export async function GET(req: NextRequest) {
  const auth = req.headers.get("authorization") ?? "";
  const bearer = auth.replace(/^Bearer\s+/i, "");
  const secret = process.env.CRON_SECRET;
  if (!secret || !safeEqual(bearer, secret)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  // Counted from here, so the domain pass below spends from the same budget.
  const startedAt = Date.now();

  /*
   * Agencies' sending domains first, before either early return below — an
   * hour with nothing due is exactly when a domain whose DNS just caught up
   * should start sending under the agency's own name. Bounded, and it never
   * throws: one agency's DNS must not cost anyone their report.
   */
  const domains: RefreshSummary = await refreshDomains({ budgetMs: DOMAIN_BUDGET_MS }).catch(
    (err) => {
      console.error("[cron/reports] domain refresh failed:", err);
      return { checked: 0, verified: 0, expired: 0, errors: 1 };
    },
  );

  /*
   * Shared GoHighLevel sub-accounts: the hourly repair (`share-sweep.ts`), also
   * before the early returns — it has nothing to do with email. Bounded, never
   * throws, and reports counts only: this output lands in public workflow logs.
   */
  const shares: SweepSummary | { errors: number } = await sweepShares({ budgetMs: SHARE_SWEEP_BUDGET_MS }).catch(
    (err) => {
      console.error("[cron/reports] share sweep failed:", err);
      return { errors: 1 };
    },
  );

  if (!emailConfigured()) {
    /*
     * 200, not an error. An unconfigured deployment is a supported state, and a
     * cron that reports failure every hour for a feature nobody switched on
     * trains people to ignore the one time it means something.
     */
    return NextResponse.json({
      ok: true,
      skipped: "email not configured",
      hint: "Set RESEND_API_KEY and REPORT_FROM (or RESEND_FROM) to enable scheduled reports.",
      domains,
      shares,
    });
  }

  const now = new Date();

  const schedules = await dueSchedules();
  if (schedules.length === 0) {
    return NextResponse.json({ ok: true, schedules: 0, sent: 0, domains, shares });
  }

  const clientRows = await db
    .select()
    .from(clients)
    .where(inArray(clients.id, [...new Set(schedules.map((s) => s.clientId))]));
  const byId = new Map(clientRows.map((c) => [c.id, c]));

  const results: Array<{
    client: string;
    platform: string;
    sent: boolean;
    reason?: string;
    period?: string;
  }> = [];
  let sent = 0;
  let deferred = 0;
  /*
   * 🔴 Counted HERE, beside the code that knows what each reason means.
   *
   * The workflow's log is public, so it prints counts and never `results`,
   * which name every client — and whether an hour's run warns is decided by
   * this number alone. It used to be decided in the YAML, against a list of
   * reasons it took to be harmless that nothing kept in step with this file:
   * "client is paused" and "client is archived" were never on it, so every
   * such schedule warned, by client slug, every hour.
   *
   * A failure is a send that was due and did not go out — its reason is the
   * schedule's `lastError`, on its panel — or one that threw before it could
   * be recorded, whose reason is in the function logs (see the catch below).
   */
  let failed = 0;

  for (const schedule of schedules) {
    if (Date.now() - startedAt > BUDGET_MS) {
      // Never let a budget cut read as "nothing was due".
      deferred++;
      continue;
    }

    const client = byId.get(schedule.clientId);
    if (!client) continue;
    /*
     * Archived clients keep their schedule row rather than having it deleted —
     * un-archiving should restore what was configured — but they must not be
     * emailed. Checked here rather than in the query so the reason is visible
     * in the response.
     */
    if (client.status !== "active") {
      results.push({
        client: client.slug,
        platform: schedule.platform,
        sent: false,
        reason: `client is ${client.status}`,
      });
      continue;
    }

    try {
      const outcome = await sendScheduledReport(client, schedule, now);
      if (outcome.sent) {
        sent++;
        results.push({
          client: client.slug,
          platform: schedule.platform,
          sent: true,
          period: outcome.period.label,
        });
      } else {
        if (outcome.failed) failed++;
        results.push({
          client: client.slug,
          platform: schedule.platform,
          sent: false,
          reason: outcome.reason,
        });
      }
    } catch (err) {
      // One client's failure must not stop the rest of the book.
      console.error(`[cron/reports] ${client.slug} failed:`, err);
      failed++;
      results.push({
        client: client.slug,
        platform: schedule.platform,
        sent: false,
        reason: "unhandled error",
      });
    }
  }

  return NextResponse.json({
    ok: true,
    schedules: schedules.length,
    sent,
    failed,
    deferred,
    ms: Date.now() - startedAt,
    results,
    domains,
    shares,
  });
}
