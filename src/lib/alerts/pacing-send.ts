import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { clients, type Client } from "@/db/schema";
import { decryptNullable } from "@/lib/crypto";
import { loadPacing } from "@/lib/budgets";
import type { AdPlatform } from "@/lib/platforms";
import { classifyWebhookUrl } from "./compose";
import { post } from "./send";
import {
  composePacingBody,
  decidePacingAlert,
  lastAlertFor,
  readPacingAlertLog,
  recordPacingAlerts,
  writePacingAlertLog,
  type PacingAlertItem,
  type PacingAlertKind,
  type PacingSkipReason,
} from "./pacing";
import { appBaseUrl } from "@/lib/app-url";

/**
 * Sending the budget-pacing alert.
 *
 * The decision is in `./pacing` and is pure; this is the I/O around it — read
 * the destination, compute pacing for each platform, claim, post.
 *
 * Every platform the client runs is checked on each run, and each is compared
 * only with what was last said about that same platform (`PacingAlertLog`).
 * Whatever is due goes out as ONE message. Checking platforms in turn and
 * letting the first with something to say speak, against one shared verdict,
 * is what made two platforms drifting in opposite directions take turns on
 * every run.
 *
 * Two rules carried over from the lead alert, for the same reasons:
 *
 * **Nothing here throws.** Every path returns a reason. This runs inside a cron
 * loop over every client, and one client's revoked webhook must not abort the
 * run for the rest of the book. Nor may one platform's failed query silence the
 * others on the same client.
 *
 * **The claim is written BEFORE the request.** A timeout says nothing about
 * what the far end did, so a request that may have been delivered is recorded
 * as delivered. A duplicate ping costs more than a missed one — this is a
 * once-a-week message about a slow-moving fact, not a lead with a five-minute
 * half-life.
 */

/** Why one platform is not in the message. */
export interface PacingPlatformNote {
  platform: AdPlatform;
  reason: PacingSkipReason | "failed";
  detail?: string;
}

export type PacingAlertOutcome =
  | {
      sent: true;
      items: Array<{ platform: AdPlatform; kind: PacingAlertKind }>;
      notes: PacingPlatformNote[];
    }
  | {
      sent: false;
      reason:
        | "disabled"
        | "no_destination"
        /** Every platform was on pace, in cooldown, or otherwise quiet. */
        | "nothing_to_say"
        | "bad_destination"
        | "failed"
        /** Another run claimed this client after this one read it. */
        | "claimed_elsewhere";
      detail?: string;
      /** What the message would have said — set when it was claimed but not delivered. */
      items?: Array<{ platform: AdPlatform; kind: PacingAlertKind }>;
      notes: PacingPlatformNote[];
    };

export async function alertPacing(
  client: Client,
  platforms: readonly AdPlatform[],
  now: Date = new Date(),
): Promise<PacingAlertOutcome> {
  try {
    return await run(client, platforms, now);
  } catch (err) {
    console.error("[alerts] pacing send failed", err);
    return { sent: false, reason: "failed", detail: String(err), notes: [] };
  }
}

async function run(
  client: Client,
  platforms: readonly AdPlatform[],
  now: Date,
): Promise<PacingAlertOutcome> {
  /*
   * The two cheap gates first, which `decidePacingAlert` also applies: a
   * client with alerts switched off costs no queries at all.
   */
  if (!client.alertsEnabled) return { sent: false, reason: "disabled", notes: [] };
  const raw = decryptNullable(client.alertWebhookEncrypted);
  if (!raw) return { sent: false, reason: "no_destination", notes: [] };

  const log = readPacingAlertLog(client.lastPacingAlertStatus, client.lastPacingAlertAt);
  const due: PacingAlertItem[] = [];
  const notes: PacingPlatformNote[] = [];

  // One platform at a time: each is several queries, and this loop runs over
  // the whole book.
  for (const platform of platforms) {
    let pacing;
    try {
      pacing = await loadPacing(client, platform);
    } catch (err) {
      console.error(`[alerts] ${client.slug}: ${platform} pacing failed`, err);
      notes.push({ platform, reason: "failed", detail: String(err) });
      continue;
    }

    const decision = decidePacingAlert({
      pacing,
      alertsEnabled: client.alertsEnabled,
      hasDestination: true,
      last: lastAlertFor(log, platform, pacing.monthKey),
      now,
    });
    if (decision.send && decision.kind) {
      due.push({ platform, kind: decision.kind, pacing });
    } else {
      notes.push({ platform, reason: decision.reason ?? "on_pace" });
    }
  }

  if (due.length === 0) {
    const failure = notes.find((n) => n.reason === "failed");
    return failure
      ? { sent: false, reason: "failed", detail: `${failure.platform}: ${failure.detail}`, notes }
      : { sent: false, reason: "nothing_to_say", notes };
  }

  const check = classifyWebhookUrl(raw);
  if (!check.ok || !check.target) {
    return { sent: false, reason: "bad_destination", detail: check.error ?? undefined, notes };
  }

  /*
   * The claim. See the header — written first, deliberately. And only if the
   * stored log is still the one read above: a second run that read the same
   * row (a manual run overlapping the schedule) finds it changed, claims
   * nothing, and sends nothing, instead of repeating this message.
   */
  const claimed = await db
    .update(clients)
    .set({
      lastPacingAlertAt: now,
      lastPacingAlertStatus: writePacingAlertLog(
        recordPacingAlerts(
          log,
          due.map((d) => ({ platform: d.platform, kind: d.kind, month: d.pacing.monthKey })),
          now,
        ),
      ),
    })
    .where(
      and(
        eq(clients.id, client.id),
        client.lastPacingAlertStatus === null
          ? isNull(clients.lastPacingAlertStatus)
          : eq(clients.lastPacingAlertStatus, client.lastPacingAlertStatus),
      ),
    )
    .returning({ id: clients.id });
  if (claimed.length === 0) {
    return { sent: false, reason: "claimed_elsewhere", notes };
  }

  const items = due.map(({ platform, kind }) => ({ platform, kind }));
  const base = appBaseUrl();
  // One platform: open the dashboard on it. Several: the client's own default.
  const dashboardUrl = base
    ? `${base}/c/${client.slug}${due.length === 1 ? `?platform=${due[0].platform}` : ""}`
    : null;
  const body = composePacingBody(check.target, due, {
    clientName: client.name,
    dashboardUrl,
  });

  const result = await post(raw, body);
  if (!result.ok) {
    console.error(`[alerts] ${client.slug}: pacing destination rejected`, result.detail);
    return { sent: false, reason: "failed", detail: result.detail, items, notes };
  }
  return { sent: true, items, notes };
}
