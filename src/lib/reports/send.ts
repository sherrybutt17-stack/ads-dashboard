import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { reportSchedules, reportSends, type Client } from "@/db/schema";
import { mintShareLink } from "@/lib/share";
import { loadBoardContext } from "@/lib/board/context";
import { needsReach } from "@/lib/board/document";
import { ensurePeriodReach } from "@/lib/board/reach";
import { getBoard } from "@/lib/board/store";
import { windowFromKeys } from "@/lib/dates";
import { emailConfigured, EmailError } from "./email";
import { sendForAgency } from "@/lib/email-domains/deliver";
import { isDue, type Cadence, type Period } from "./schedule";
import { renderReportEmail } from "./template";
import { appBaseUrl } from "@/lib/app-url";

/**
 * Sending one client their report.
 *
 * ── 🔴 The client's BOARD, not the standard report ──────────────────
 *
 * The schedule predates the board and linked the standard report for every
 * send. The board is what the agency builds for the client and what the
 * client opens in the dashboard, and the two need not agree: the report's
 * lead tiles count only CRM leads under the paid-lead filter, while a board
 * shows the tiles the agency chose — the ad platform's own results among
 * them. The first scheduled email (Dec 2026) put the report's "0 new leads"
 * in front of a client the agency had built a board for. So the email links
 * the board, frozen as stored at the moment it goes — the same document
 * "Email this report → board" sends.
 *
 * 🔴 Never a stand-in. A board that is empty, or cannot be read cleanly right
 * now, sends NOTHING: the period is marked failed with the reason on the
 * schedule's panel and retried on the next run — the way the one-off share
 * refuses an empty board. Freezing the starter board, or the report, in its
 * place would email the client something the agency never built, record it as
 * sent, and never retry: the complaint this exists to fix.
 *
 * ── 🔴 A LINK, never an attachment ────────────────────────────────────
 *
 * The obvious design is to attach the PDF. It is also the one that cannot be
 * undone: a PDF in an inbox has no expiry, no revocation, and no way to correct
 * a figure that Meta later restates — and Meta restates for up to 28 days, so a
 * monthly report sent on the 1st is provisional for most of its life.
 *
 * A share link keeps every one of those properties. It expires, it can be
 * revoked the moment a number turns out to be wrong, it can carry a password,
 * and what it opens is resolved at view time — so a branding change or a
 * corrected figure reaches every link already sent. It also carries no
 * lead-level data, which an emailed file would need separate thought about.
 *
 * ── 🔴 The row is inserted BEFORE the email is sent ───────────────────
 *
 * `report_sends` has a unique constraint on (client, platform, period). The
 * insert is attempted first and a conflict aborts the send. That ordering is
 * the entire idempotency story: two cron invocations racing — which happens
 * whenever a run is retried — both compute the same period, and exactly one
 * wins the insert. Sending first and recording afterwards would send twice and
 * record once.
 *
 * The cost is that a crash between insert and send leaves a row marked
 * `sending` and no email. That is the right way round: a missing report is
 * visible on the schedule and fixable by hand, whereas a client receiving the
 * same report three times is not recoverable at all.
 */

/** A board read that failed for now: the next run tries again. */
const BOARD_UNREADABLE_NOW =
  "This client's board could not be read just now, so nothing was sent. It will be tried again on the next run.";

export type SendOutcome =
  /**
   * Not sent, and nothing is wrong: not due yet, already sent, claimed by
   * another run, nobody to send it to. What almost every schedule answers
   * almost every hour.
   */
  | { sent: false; failed?: false; reason: string }
  /**
   * 🔴 Due, claimed, and NOT sent — the one way of not sending that is a
   * failure. Its reason is also the schedule's `lastError`, which the
   * schedule's panel shows, and the period is retried next run.
   *
   * The cron counts these, and the hourly workflow warns on that count alone
   * (its log is public, so it never sees which schedule or why). Set it on
   * anything else and every hour warns about a schedule doing exactly what it
   * was set up to do; drop it here and a schedule that stopped working never
   * warns at all.
   */
  | { sent: false; failed: true; reason: string }
  | {
      sent: true;
      period: Period;
      recipients: number;
      shareLinkId: string;
      /** What the link opens: always the client's board — there is no stand-in. */
      document: "board";
    };

export async function sendScheduledReport(
  client: Client,
  schedule: typeof reportSchedules.$inferSelect,
  now: Date = new Date(),
  /**
   * `manual` is "Send now": the last complete period straight away, whatever
   * the hour and wherever the schedule's pointer stands. Still at most once
   * per period — the claim below decides that for both kinds of send.
   */
  opts: { manual?: boolean } = {},
): Promise<SendOutcome> {
  if (!emailConfigured()) return { sent: false, reason: "email not configured" };

  const recipients = (schedule.recipients ?? []).filter(Boolean);
  if (recipients.length === 0) {
    return { sent: false, reason: "no recipients" };
  }

  const verdict = isDue(
    {
      enabled: schedule.enabled,
      cadence: schedule.cadence as Cadence,
      timezone: client.timezone,
      sendHour: schedule.sendHour,
      lastSentKey: schedule.lastSentPeriod,
    },
    now,
    opts.manual ? "manual" : "schedule",
  );
  if (!verdict.due) return { sent: false, reason: verdict.reason };

  const { period, skipped } = verdict;
  const platform = schedule.platform;

  /*
   * Claim the period. A conflict means another invocation already has it —
   * not an error, and not something to report as a failure.
   */
  const claimed = await db
    .insert(reportSends)
    .values({
      clientId: client.id,
      platform,
      periodKey: period.key,
      periodStart: period.startKey,
      periodEnd: period.endKey,
      recipients,
      status: "sending",
      skippedPeriods: skipped.map((p) => p.key),
    })
    .onConflictDoNothing({
      target: [reportSends.clientId, reportSends.platform, reportSends.periodKey],
      /*
       * 🔴 This `where` is NOT optional, and omitting it broke every send.
       *
       * `report_sends_period_key` is a PARTIAL unique index
       * (`WHERE status <> 'failed'`). Postgres will not infer a partial index as
       * an ON CONFLICT arbiter unless the statement repeats its predicate — it
       * raises `there is no unique or exclusion constraint matching the ON
       * CONFLICT specification` (42P10) instead. Since this insert sits OUTSIDE
       * the try/catch below, that threw straight out of the function on every
       * invocation, so no scheduled report was ever sent.
       *
       * It typechecks either way, and the index is genuinely there — which is
       * why nothing caught it until a test actually ran the insert. Drizzle
       * renders this as `ON CONFLICT (...) WHERE ... DO NOTHING`, which is the
       * form Postgres can match against the partial index.
       */
      where: sql`${reportSends.status} <> 'failed'`,
    })
    .returning({ id: reportSends.id });

  const sendRow = claimed[0];
  if (!sendRow) return { sent: false, reason: "already claimed by another run" };

  try {
    /*
     * 🔴 Refused before a link is minted, rather than emailing `/r/<token>`.
     *
     * This used `appBaseUrlOr("")`, so a deployment that could not work out its
     * own public address emailed a client a bare relative path — a link that
     * opens nothing — and recorded the report as sent. Throwing here lands in
     * the catch below: the period is marked failed, the reason shows on the
     * schedule panel, and the next run retries once the address is set. Same
     * rule the ad-hoc "Email this report" route already applies.
     */
    const base = appBaseUrl();
    if (!base) {
      throw new EmailError(
        "This deployment's public URL could not be determined, so an emailed link would not open. Set NEXT_PUBLIC_APP_URL.",
        501,
        true,
      );
    }

    /*
     * The board AS STORED, read here — the share routes' rule: a board link
     * freezes what the agency built, never anything handed in. A client who
     * never customised one has the starter board their dashboard shows.
     *
     * 🔴 Strictly. The live page degrades quietly when a read fails (the
     * starter board, "not connected", "no custom metrics") because the next
     * load corrects it; a frozen link never would. Every failure below throws
     * an EmailError, which the catch turns into a failed, retried period.
     */
    let context: Awaited<ReturnType<typeof loadBoardContext>>;
    try {
      context = await loadBoardContext(client, { strict: true });
    } catch (err) {
      console.error("[reports] board context unavailable:", err);
      throw new EmailError(BOARD_UNREADABLE_NOW, 503, false);
    }
    const stored = await getBoard(client.id, context.starter);
    if (stored.problem === "unavailable" || stored.problem === "newer_version") {
      throw new EmailError(BOARD_UNREADABLE_NOW, 503, false);
    }
    if (stored.problem === "unreadable") {
      throw new EmailError(
        "This client's saved board could not be read, so nothing was sent. Open the board and save it again, then use Send now.",
        422,
        true,
      );
    }
    const board = stored.widgets;
    if (board.length === 0) {
      throw new EmailError(
        "This client's board is empty, so nothing was sent. Add a widget to the board — the next run sends it — or use Send now.",
        422,
        true,
      );
    }

    /*
     * A board's reach tile reads the period's reach from the cache only — the
     * share routes' reason — so ask Meta BEFORE the email goes, as the board
     * PDF does: a recipient who opens it at once must not find the tile empty,
     * and a request still running when this function returns may never land.
     * Bounded; never throws. A timeout still sends — reach is one tile.
     */
    if (needsReach(board, context.registry)) {
      await ensurePeriodReach(
        client,
        windowFromKeys(period.startKey, period.endKey, client.timezone),
        { timeoutMs: 15_000 },
      ).catch(() => undefined);
    }

    const { token, row: link } = await mintShareLink({
      clientId: client.id,
      rangeStart: period.startKey,
      rangeEnd: period.endKey,
      // A board covers every platform at once; the column is unused for it.
      platform: "meta",
      label: `${period.label} — emailed`,
      ttlDays: schedule.linkTtlDays,
      createdBy: "schedule",
      board,
      boardMetrics: context.metrics,
    });

    const url = `${base}/r/${token}`;

    const mail = renderReportEmail({
      clientName: context.branding.displayName || client.name,
      period,
      url,
      expiresAt: link.expiresAt,
      skipped,
      document: "board",
    });

    // From the agency's own domain when it has a verified one, ours otherwise.
    const { id } = await sendForAgency(client.agencyId, { to: recipients, ...mail });

    await db
      .update(reportSends)
      .set({ status: "sent", providerId: id, shareLinkId: link.id, sentAt: new Date() })
      .where(eq(reportSends.id, sendRow.id));

    await db
      .update(reportSchedules)
      .set({
        /*
         * 🔴 Forwards only. "Send now" can send a period OLDER than the
         * pointer — a week, after the schedule was switched to monthly and its
         * pointer moved to the month's end — and setting the pointer back to
         * it would hand the schedule periods it has already dealt with.
         */
        lastSentPeriod: sql`greatest(coalesce(${reportSchedules.lastSentPeriod}, ''), ${period.key}::text)`,
        lastSentAt: new Date(),
        // Cleared on success, so a stale failure cannot sit on the UI forever.
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(reportSchedules.id, schedule.id));

    return {
      sent: true,
      period,
      recipients: recipients.length,
      shareLinkId: link.id,
      document: "board",
    };
  } catch (err) {
    const message =
      err instanceof EmailError ? err.message : "Could not send the report.";
    console.error("[reports] send failed:", err);

    await db
      .update(reportSends)
      .set({ status: "failed", error: message })
      .where(eq(reportSends.id, sendRow.id));

    /*
     * 🔴 `lastSentPeriod` is NOT advanced, so the next run retries this same
     * period — and the row just marked `failed` no longer blocks it, because
     * the unique index excludes failures. The failed row stays as history.
     *
     * Getting this wrong in either direction is bad: advance the pointer and
     * the report is never sent, keep a blocking claim and one provider blip
     * loses that period permanently.
     */
    await db
      .update(reportSchedules)
      .set({ lastError: message, updatedAt: new Date() })
      .where(eq(reportSchedules.id, schedule.id));

    return { sent: false, failed: true, reason: message };
  }
}

/** Every enabled schedule, with its client. */
export async function dueSchedules() {
  return db
    .select()
    .from(reportSchedules)
    .where(and(eq(reportSchedules.enabled, true)));
}
