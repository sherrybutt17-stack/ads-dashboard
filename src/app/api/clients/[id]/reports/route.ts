import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";
import { db } from "@/db";
import { reportSchedules, reportSends } from "@/db/schema";
import { getSessionUser, requireClient } from "@/lib/auth";
import { record, requestContext } from "@/lib/audit";
import { rateLimit } from "@/lib/rate-limit";
import { emailConfigured, emailConfig, senderProblem } from "@/lib/reports/email";
import {
  isDue,
  lastCompletePeriod,
  startPointer,
  upcomingSend,
  type Cadence,
} from "@/lib/reports/schedule";
import { sendScheduledReport } from "@/lib/reports/send";
import { senderFor } from "@/lib/email-domains/deliver";
import { parseAdPlatform } from "@/lib/platforms";

/**
 * The scheduled-report configuration for one client.
 *
 * **Staff only.** Recipients are an outbound address list — a client-role user
 * able to edit it could have their own report mailed anywhere, and the report is
 * a link that opens without a login. Same reasoning as the alert destination.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CADENCES = ["weekly", "monthly"] as const;
const MAX_RECIPIENTS = 10;

const Body = z
  .object({
    platform: z.enum(["meta", "google"]).default("meta"),
    enabled: z.boolean().optional(),
    cadence: z.enum(CADENCES).optional(),
    sendHour: z.number().int().min(0).max(23).optional(),
    recipients: z
      .array(z.string().trim().email().max(320))
      .max(MAX_RECIPIENTS)
      .optional(),
    linkTtlDays: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional(),
    /** Send this period's report now, without waiting for the schedule. */
    sendNow: z.boolean().optional(),
  })
  // Strict: an unknown key is a 400 rather than a silently ignored field.
  .strict();

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const got = await requireClient(id);
  if ("denied" in got) return got.denied;
  const { client } = got;

  const platform = parseAdPlatform(req.nextUrl.searchParams.get("platform"));
  const [row] = await db
    .select()
    .from(reportSchedules)
    .where(
      and(
        eq(reportSchedules.clientId, client.id),
        eq(reportSchedules.platform, platform),
      ),
    );

  const cfg = emailConfig();

  /*
   * 🔴 The last email this schedule actually SENT, read from `report_sends`.
   *
   * Not `last_sent_period`: that is the schedule's pointer, which switching a
   * schedule on moves past periods that were never emailed (see
   * `startPointer`). The panel used to print it raw — "Last sent 2026-11-29 on
   * 2026-12-01" — and would now be naming periods nobody received.
   */
  const [last] = row
    ? await db
        .select({
          sentAt: reportSends.sentAt,
          periodStart: reportSends.periodStart,
          periodEnd: reportSends.periodEnd,
        })
        .from(reportSends)
        .where(
          and(
            eq(reportSends.clientId, client.id),
            eq(reportSends.platform, platform),
            eq(reportSends.status, "sent"),
          ),
        )
        .orderBy(desc(reportSends.sentAt))
        .limit(1)
    : [];

  return NextResponse.json({
    schedule: row ?? null,
    /*
     * The setup state travels with the config so the panel can be specific
     * rather than showing a generic "not configured". A wrong sender domain and
     * a missing API key need different actions.
     */
    configured: emailConfigured(),
    senderProblem: cfg ? senderProblem(cfg.from) : null,
    /** Whose address the report would leave from. Never throws. */
    sender: await senderFor(client.agencyId),
    /*
     * When the next email goes is worked out in the panel, from the same pure
     * functions the cron uses (`upcomingSend`), so it can follow the form as
     * it is edited rather than only once it is saved.
     */
    lastSend:
      last && last.sentAt
        ? {
            sentAt: last.sentAt,
            periodStart: dateKey(last.periodStart),
            periodEnd: dateKey(last.periodEnd),
          }
        : null,
  });
}

/** A `date` column as `yyyy-MM-dd`, whichever shape the driver returned. */
function dateKey(v: string | Date): string {
  return typeof v === "string" ? v.slice(0, 10) : v.toISOString().slice(0, 10);
}

/**
 * Why "Send now" sent nothing, in words for the person who pressed it.
 *
 * It used to show the internal reason as it was — "already_sent", in red —
 * which reads as a fault on a button that was doing its job.
 */
async function sendNowRefusal(
  reason: string,
  schedule: typeof reportSchedules.$inferSelect,
  timezone: string,
  now: Date,
): Promise<string> {
  switch (reason) {
    case "already_sent":
    case "already claimed by another run": {
      const cadence = schedule.cadence as Cadence;
      const period = lastCompletePeriod(cadence, timezone, now);
      /*
       * A claim is "sent" or still "sending" — the cron mid-send, in the
       * seconds between claiming the period and moving the pointer. Saying
       * "already sent" then, and naming the same period as the next one at a
       * time already gone, contradicted itself.
       */
      const [claim] = await db
        .select({ status: reportSends.status })
        .from(reportSends)
        .where(
          and(
            eq(reportSends.clientId, schedule.clientId),
            eq(reportSends.platform, schedule.platform),
            eq(reportSends.periodKey, period.key),
            ne(reportSends.status, "failed"),
          ),
        )
        .limit(1);
      let text =
        claim?.status === "sending"
          ? `The ${period.label} report is being sent right now, and a report is never sent twice.`
          : `The ${period.label} report has already been sent, and a report is never sent twice.`;
      if (schedule.enabled) {
        // Past the refused period whatever the pointer says, so "the next one"
        // is never the period just refused.
        const pointer =
          schedule.lastSentPeriod && schedule.lastSentPeriod > period.key
            ? schedule.lastSentPeriod
            : period.key;
        const next = upcomingSend(
          { cadence, timezone, sendHour: schedule.sendHour, lastSentKey: pointer },
          now,
        );
        text += next.overdue
          ? ` The next one, for ${next.period.label}, goes on the next hourly run.`
          : ` The next one, for ${next.period.label}, goes ${format(
              new TZDate(next.at, timezone),
              "EEE d MMM 'at' HH:mm",
            )} (${timezone}).`;
      }
      return text;
    }
    case "no recipients":
      return "Add at least one email address to send to.";
    case "email not configured":
      return "Email is not set up on this server yet.";
    default:
      // A failed send: already a sentence, and already on the schedule panel.
      return reason;
  }
}

export async function PUT(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const got = await requireClient(id);
  if ("denied" in got) return got.denied;
  const { client } = got;

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid request" },
      { status: 400 },
    );
  }
  const { platform, sendNow, ...fields } = parsed.data;

  const gate = rateLimit(`reports:${client.id}`, 30, 10 * 60_000);
  if (!gate.ok) {
    return NextResponse.json(
      { error: "Too many changes. Try again shortly." },
      {
        status: 429,
        headers: { "Retry-After": String(Math.ceil(gate.retryAfterMs / 1000)) },
      },
    );
  }

  const session = await getSessionUser();
  const actor = session?.userId ?? "unknown";

  /*
   * Recipients are deduplicated and lowercased on write. Two spellings of one
   * address would send the same person two copies, and nothing downstream is
   * going to notice that they are the same mailbox.
   */
  const recipients = fields.recipients
    ? [...new Set(fields.recipients.map((r) => r.trim().toLowerCase()))]
    : undefined;

  /*
   * 🔴 Switching the schedule on — or changing how often it sends — starts it
   * at the NEXT send time (`startPointer`). Without this, a schedule switched
   * on during a Tuesday found last week "due and never sent" and emailed it at
   * the next cron run: a day late, at an hour nobody chose (Dec 2026).
   */
  const now = new Date();
  const [before] = await db
    .select()
    .from(reportSchedules)
    .where(
      and(
        eq(reportSchedules.clientId, client.id),
        eq(reportSchedules.platform, platform),
      ),
    );
  const pointer = startPointer(
    {
      before: before
        ? {
            enabled: before.enabled,
            cadence: before.cadence as Cadence,
            lastSentKey: before.lastSentPeriod,
            hasRecipients: (before.recipients ?? []).filter(Boolean).length > 0,
          }
        : null,
      after: {
        enabled: fields.enabled ?? before?.enabled ?? false,
        cadence: fields.cadence ?? (before?.cadence as Cadence | undefined) ?? "monthly",
        sendHour: fields.sendHour ?? before?.sendHour ?? 8,
        hasRecipients: (recipients ?? before?.recipients ?? []).filter(Boolean).length > 0,
      },
      timezone: client.timezone,
    },
    now,
  );
  const movePointer = pointer !== null && pointer !== (before?.lastSentPeriod ?? null);

  const [row] = await db
    .insert(reportSchedules)
    .values({
      clientId: client.id,
      platform,
      enabled: fields.enabled ?? false,
      cadence: fields.cadence ?? "monthly",
      sendHour: fields.sendHour ?? 8,
      recipients: recipients ?? [],
      linkTtlDays: fields.linkTtlDays ?? 30,
      lastSentPeriod: pointer,
      updatedBy: actor,
    })
    .onConflictDoUpdate({
      target: [reportSchedules.clientId, reportSchedules.platform],
      /*
       * Only the keys actually supplied. A spread of the whole parsed body
       * would reset `cadence` to its default every time someone toggled
       * `enabled` — the write-path defect the layout work already learned once.
       */
      set: {
        ...(fields.enabled !== undefined ? { enabled: fields.enabled } : {}),
        ...(fields.cadence !== undefined ? { cadence: fields.cadence } : {}),
        ...(fields.sendHour !== undefined ? { sendHour: fields.sendHour } : {}),
        ...(recipients !== undefined ? { recipients } : {}),
        ...(fields.linkTtlDays !== undefined
          ? { linkTtlDays: fields.linkTtlDays }
          : {}),
        /*
         * Forwards only, in SQL rather than from `before`: a cron run that
         * sent a newer period between that read and this write keeps its
         * pointer.
         */
        ...(movePointer
          ? {
              lastSentPeriod: sql`greatest(coalesce(${reportSchedules.lastSentPeriod}, ''), ${pointer}::text)`,
            }
          : {}),
        updatedAt: new Date(),
        updatedBy: actor,
      },
    })
    .returning();

  await record({
    action: "reports.schedule_saved",
    targetType: "client",
    targetId: client.id,
    clientId: client.id,
    ...requestContext(req),
    metadata: {
      platform,
      enabled: row.enabled,
      cadence: row.cadence,
      recipients: row.recipients.length,
      // Set when this save (re)started the schedule: nothing at or before this
      // period goes out on the schedule.
      ...(movePointer ? { startsAfter: row.lastSentPeriod } : {}),
    },
  });

  if (!sendNow) return NextResponse.json({ schedule: row });

  if (!emailConfigured()) {
    return NextResponse.json(
      { schedule: row, sent: false, error: "Email is not configured." },
      { status: 200 },
    );
  }

  /*
   * 🔴 A manual send goes through the SAME path as the cron, including the
   * claim on `report_sends`. Clicking "Send now" for a period that has already
   * gone out does nothing — which is the correct behaviour and the reason this
   * is not a separate, simpler code path.
   *
   * `manual`: now, whatever the hour — it used to refuse with "too_early"
   * before the send hour — and whatever the pointer, which switching the
   * schedule on moves past last week without last week having been sent.
   */
  const outcome = await sendScheduledReport(
    client,
    { ...row, enabled: true },
    new Date(),
    { manual: true },
  );

  await record({
    action: "reports.sent_manually",
    targetType: "client",
    targetId: client.id,
    clientId: client.id,
    ...requestContext(req),
    metadata: { platform, sent: outcome.sent, reason: outcome.sent ? null : outcome.reason },
  });

  return NextResponse.json({
    schedule: row,
    sent: outcome.sent,
    ...(outcome.sent
      ? { period: outcome.period.label, recipients: outcome.recipients, document: outcome.document }
      : {
          error: await sendNowRefusal(outcome.reason, row, client.timezone, new Date()),
          // Not a fault — the panel shows it as a note, not in red.
          alreadySent:
            outcome.reason === "already_sent" ||
            outcome.reason === "already claimed by another run",
        }),
  });
}

/**
 * Would a send fire right now? Used by the panel to explain itself.
 *
 * Exported for the tests rather than the route — the verdict is pure and worth
 * asserting directly.
 */
export function describeNext(
  schedule: typeof reportSchedules.$inferSelect,
  timezone: string,
  now: Date,
) {
  return isDue(
    {
      enabled: schedule.enabled,
      cadence: schedule.cadence as Cadence,
      timezone,
      sendHour: schedule.sendHour,
      lastSentKey: schedule.lastSentPeriod,
    },
    now,
  );
}
