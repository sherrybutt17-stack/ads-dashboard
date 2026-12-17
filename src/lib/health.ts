import type { AdPlatform } from "@/lib/metrics/queries";
import { getFunnelCounts, paidLeadPredicate } from "@/lib/metrics/queries";
import { and, desc, eq, gte, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  fbDailyMetrics,
  googleAdAccounts,
  googleDailyMetrics,
  tiktokAdAccounts,
  tiktokDailyMetrics,
  metaAdAccounts,
  pipelineStages,
  syncRuns,
  tagStageMappings,
  REQUIRED_CANONICAL_STAGES,
  type Client,
} from "@/db/schema";
import { getGhlClientAsync } from "@/lib/ghl/process";
import { getInstallationForClient } from "@/lib/ghl/oauth";
import { activeAdAccounts, metaClientForAccount } from "@/lib/meta/accounts";
import { tokenExpiryState } from "@/lib/meta/oauth";
import {
  activeGoogleAccounts,
  googleClientForAccount,
} from "@/lib/google/accounts";
import { activeTiktokAccounts } from "@/lib/tiktok/accounts";
import { TiktokApiError, TiktokClient } from "@/lib/tiktok/client";
import { decryptNullable } from "@/lib/crypto";
import type { GoogleAdAccount, TiktokAdAccount } from "@/db/schema";
import { PLATFORM_LABEL } from "@/lib/platforms";
import {
  describeFailure,
  describeStoredFailure,
  redactDiagnostics,
  type RedactedFailure,
} from "@/lib/health-errors";
import { trailingWindowInclusive } from "@/lib/dates";
import { formatCurrency, funnelCoherence } from "@/lib/metrics/compute";
// Shared with the dashboard's own pipe status, so the checklist and the panels
// can never disagree about whether a client is behind.
import { getAdPipeStatus, FULL_SYNC_KINDS } from "@/lib/metrics/pipe-status";
import { FROM_AD, FUNNEL_CONTACTS, FUNNEL_TRANSITIONS, leadLedger } from "@/lib/metrics/ledger";
import { loadShareForClient, shareClients, type Share } from "@/lib/ghl/share";

function resultRows<T>(result: unknown): T[] {
  return ((result as { rows?: T[] })?.rows ?? []) as T[];
}

/**
 * Connection health checks.
 *
 * This module exists because of how the system it replaces failed. The source
 * spreadsheet had six of seven report blocks completely empty, SHOWN stuck at 0
 * for its entire history alongside three closed-won deals, and two months of
 * leads recorded against $0.00 spend — and none of it was noticed, because a
 * broken pipe and a quiet month look identical in a grid of zeros.
 *
 * So the central distinction here is AMBER vs RED:
 *   - red   = we cannot get data (broken credential, unreachable account)
 *   - amber = we can get data, and the data says nothing is happening
 *   - green = flowing
 *
 * Collapsing amber into green hides dead pipes. Collapsing it into red trains
 * people to ignore alarms. Both failures are how you end up with a dashboard
 * nobody trusts.
 */

export type HealthLevel = "green" | "amber" | "red" | "unknown";

export interface HealthCheck {
  id: string;
  label: string;
  level: HealthLevel;
  message: string;
  /** What to do about it, when there is something to do. */
  hint?: string;
  /**
   * The raw upstream error, for superadmins only.
   *
   * Never populated for an agency or client viewer — see `health-errors.ts` for
   * what these strings turn out to contain. It exists at all because when the
   * classifier returns `unknown` the raw text is the only remaining lead, and
   * the alternative is querying the database by hand while a customer waits.
   */
  diagnostic?: string;
}

export interface HealthReport {
  clientId: string;
  overall: HealthLevel;
  checks: HealthCheck[];
  checkedAt: string;
}

/**
 * Who is reading the checklist.
 *
 * 🔴 Defaults to redacted. A caller that forgets this argument gets the safe
 * answer, so the failure mode of the next person to add a surface is a missing
 * diagnostic rather than a leaked one — the same principle that made
 * `getClientById` a compile error instead of a code-review item.
 */
export interface HealthViewer {
  /** True only for `staff` / `superadmin`. Agency owners are customers now. */
  superadmin?: boolean;
}

const WEBHOOK_QUIET_HOURS = 72;

export async function runHealthChecks(
  client: Client,
  viewer: HealthViewer = {},
): Promise<HealthReport> {
  const checks: HealthCheck[] = [];
  const share = client.ghlShareInstallationId ? await loadShareForClient(db, client.id) : null;

  checks.push(await checkGhlToken(client, share));
  /*
   * A client counted by tags has no use for its pipeline mapping — an empty
   * one is not a fault there, and a stage seen in a webhook changes nothing it
   * counts. What it needs instead is a tag mapping that can find leads.
   */
  if (client.crmMappingMode === "tags") {
    checks.push(await checkTagMapping(client));
  } else {
    checks.push(await checkStageMapping(client));
    checks.push(await checkUnmappedStages(client, share));
  }
  checks.push(await checkWebhookAlive(client));
  if (share) checks.push(await checkShare(client, share));

  /*
   * 🔴 Every platform's checks are opt-in, INCLUDING Meta's.
   *
   * Google's and TikTok's already were, so that a Meta-only client never saw a
   * red "Google not connected" that really just meant "not using Google". Meta
   * was exempt from its own rule, which pinned a Google-only client to red
   * forever: "No ad accounts connected", plus an ad-level attribution check
   * looking for a `meta_ad_id` that Google can never produce — `contacts` has
   * no equivalent column for it. Since the report takes the WORST level, their
   * overall badge could never be cleared by any action available to them, and a
   * permanent alarm is an ignored checklist.
   *
   * The exception is the case where skipping would hide a real problem: a
   * client with NO platform connected at all still gets the Meta checks, so
   * "connect an ad account" is said out loud rather than passing in silence.
   */
  const metaAccounts = await activeAdAccounts(client.id);
  const googleAccounts = await activeGoogleAccounts(client.id);
  const tiktokAccounts = await activeTiktokAccounts(client.id);
  const noPlatformAtAll =
    metaAccounts.length === 0 &&
    googleAccounts.length === 0 &&
    tiktokAccounts.length === 0;

  if (metaAccounts.length > 0 || noPlatformAtAll) {
    checks.push(await checkMetaToken(client));
    checks.push(await checkMetaFreshness(client));
  }

  if (googleAccounts.length > 0) {
    checks.push(await checkGoogleToken(client, googleAccounts));
    checks.push(await checkGoogleFreshness(client));
  }

  /*
   * TikTok, on the same opt-in rule — and it needed these checks more than
   * either sibling did, because until now `health.ts` did not mention TikTok at
   * all. A TikTok pipe could die in silence: no token check, no freshness
   * check, and a dashboard that reads $0, which is a legitimate state for a
   * paused advertiser. Exactly the failure this checklist exists to catch.
   */
  if (tiktokAccounts.length > 0) {
    checks.push(await checkTiktokToken(client, tiktokAccounts));
    checks.push(await checkTiktokFreshness(client));
  }

  checks.push(await checkSpendLeadCoherence(client));
  checks.push(await checkFunnelShape(client));
  checks.push(await checkAttribution(client));
  // Ad-level attribution is a Meta-only capability — see the note on the check.
  if (metaAccounts.length > 0) {
    checks.push(await checkAdAttribution(client));
  }
  checks.push(await checkDealValues(client));

  return {
    clientId: client.id,
    overall: worst(checks.map((c) => c.level)),
    /*
     * 🔴 One chokepoint, deliberately.
     *
     * The individual checks always attach `diagnostic`; this line is the only
     * thing that decides whether it leaves the module. The alternative — each
     * check consulting the viewer — is five independent decisions and five
     * chances for the sixth check somebody adds next year to forget. Here
     * forgetting is impossible: a new check that sets `diagnostic` is stripped
     * by a line it never has to know about.
     */
    checks: redactDiagnostics(checks, viewer),
    checkedAt: new Date().toISOString(),
  };
}

/**
 * The unredacted string, for the superadmin-only `diagnostic` field.
 *
 * Truncated: some of these are an entire JSON response body, and a health row
 * is a one-line surface. The head of the message is where the cause lives.
 */
function rawText(err: unknown, limit = 400): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * When several accounts fail at once, report the cause they share.
 *
 * A list of account names says WHICH connections are down; the shared cause
 * says why, and that is the difference between "reconnect these three" and
 * "wait, Meta is throttling us".
 *
 * Mixed causes return null and the caller keeps its generic wording. Picking
 * the first cause would describe one account and be confidently wrong about the
 * rest — and "your sign-in expired" attached to an account that was merely rate
 * limited is how you get someone re-authorising a healthy connection.
 */
function sharedFailure(failures: RedactedFailure[]): RedactedFailure | null {
  const [first] = failures;
  if (!first) return null;
  return failures.every((f) => f.cause === first.cause) ? first : null;
}

function worst(levels: HealthLevel[]): HealthLevel {
  if (levels.includes("red")) return "red";
  if (levels.includes("amber")) return "amber";
  if (levels.includes("unknown")) return "unknown";
  return "green";
}

/* ------------------------------------------------------------------ */

async function checkGhlToken(client: Client, share: Share | null = null): Promise<HealthCheck> {
  const base = { id: "ghl_token", label: "GoHighLevel connection" };

  /*
   * A member of a shared sub-account has no connection of its own: its leads
   * come through the holder's app installation, which is what is checked —
   * with no GoHighLevel call, the holder's own row does that.
   */
  if (share && share.holder.id !== client.id) {
    const [inst] = resultRows<{ live: boolean }>(
      await db.execute(sql`SELECT (uninstalled_at IS NULL) AS live FROM ghl_installations WHERE id = ${share.installationId}`),
    );
    if (!inst?.live) {
      return {
        ...base,
        level: "red",
        message: `The app was uninstalled from ${share.holder.name}'s sub-account.`,
        hint: `Reinstall it from ${share.holder.name}'s Connections page.`,
      };
    }
    return {
      ...base,
      level: "green",
      message: `Gets leads from ${share.holder.name}'s sub-account (shared app connection).`,
    };
  }

  const hasCredential =
    client.ghlAuthMethod === "oauth" || Boolean(client.ghlTokenEncrypted);
  if (!hasCredential || !client.ghlLocationId) {
    return {
      ...base,
      level: "red",
      message: "Not connected",
      hint: "Install the marketplace app, or add a Private Integration Token, in Setup.",
    };
  }

  // An uninstalled app is a distinct failure from a bad token, and the fix is
  // different — say which it is rather than reporting a generic error.
  if (client.ghlAuthMethod === "oauth") {
    const installation = await getInstallationForClient(client.id);
    if (!installation) {
      return {
        ...base,
        level: "red",
        message: "No app installation found",
        hint: "Re-install the marketplace app on this sub-account.",
      };
    }
    if (installation.uninstalledAt) {
      return {
        ...base,
        level: "red",
        message: "App was uninstalled",
        hint: "The client removed the app. Stage changes are no longer being received — reinstall to resume recording.",
      };
    }
  }

  const ghl = await getGhlClientAsync(client);
  if (!ghl) {
    return {
      ...base,
      level: "red",
      message: "No usable credential (token refresh may have failed)",
      hint: "GHL refresh tokens are single-use; if one was lost the app must be reinstalled.",
    };
  }
  try {
    const loc = await ghl.getLocation(client.ghlLocationId);
    return {
      ...base,
      level: "green",
      message: `Connected to ${loc.name ?? client.ghlLocationId} (${
        client.ghlAuthMethod === "oauth" ? "app install" : "private token"
      })`,
    };
  } catch (err) {
    /*
     * Classified rather than surfaced raw. `GhlApiError` interpolates the whole
     * response body AND the request path — and the path carries the location
     * id, so the unredacted version put one sub-account's identifier on screen
     * as the headline of a failed check.
     */
    const failure = describeFailure(err, "ghl");
    return {
      ...base,
      level: "red",
      message: failure.message,
      hint: failure.hint,
      diagnostic: rawText(err),
    };
  }
}

/**
 * Every canonical stage should have at least one GHL stage bound to it.
 *
 * An unmapped stage silently zeroes that row of the funnel forever — which is
 * exactly what SHOWN = 0 looked like in the old sheet while wins were being
 * recorded downstream of it.
 */
async function checkStageMapping(client: Client): Promise<HealthCheck> {
  const base = { id: "stage_mapping", label: "Pipeline stage mapping" };
  const rows = await db
    .select({ canonical: pipelineStages.canonicalStage })
    .from(pipelineStages)
    .where(eq(pipelineStages.clientId, client.id));

  if (rows.length === 0) {
    return {
      ...base,
      level: "red",
      message: "No stages imported yet",
      hint: "Run the stage mapping step in Setup.",
    };
  }

  const mapped = new Set(rows.map((r) => r.canonical).filter(Boolean));
  // Required, not every canonical stage: `disqualified` is optional, and a
  // pipeline with no junk stage is a valid pipeline, not a broken one.
  const missing = REQUIRED_CANONICAL_STAGES.filter((s) => !mapped.has(s));

  if (missing.length === 0) {
    return {
      ...base,
      level: "green",
      message: `All ${REQUIRED_CANONICAL_STAGES.length} stages mapped${
        mapped.has("disqualified") ? " + disqualified" : ""
      }`,
    };
  }
  return {
    ...base,
    level: "amber",
    message: `${missing.length} unmapped: ${missing.join(", ")}`,
    hint: "Any stage left unmapped will read as zero in the funnel forever.",
  };
}

/**
 * Tags mode: is there a mapping that can find leads at all?
 *
 * With no tag mapped and "every new contact" off, only contacts that came from
 * an ad (a campaign or click id) count — usually far fewer than the real
 * number, which is the very gap tags mode exists to close.
 */
async function checkTagMapping(client: Client): Promise<HealthCheck> {
  const base = { id: "tag_mapping", label: "Tag mapping" };
  const rows = await db
    .select({ tag: tagStageMappings.tag, canonical: tagStageMappings.canonicalStage })
    .from(tagStageMappings)
    .where(eq(tagStageMappings.clientId, client.id));

  const leadTags = rows.filter((r) => r.canonical === "new_lead").map((r) => `"${r.tag}"`);
  const steps = new Set(rows.map((r) => r.canonical).filter((s) => s !== "new_lead"));
  const stepNote = steps.size > 0 ? ` · ${steps.size} later step${steps.size === 1 ? "" : "s"} mapped` : "";

  if (client.tagLeadEveryContact) {
    return { ...base, level: "green", message: `Every new contact counts as a lead${stepNote}` };
  }
  if (rows.length === 0) {
    return {
      ...base,
      level: "amber",
      message: "No tags mapped — only contacts with an ad campaign or click ID count as leads",
      hint: "Pick the tags that mark a lead in step 2, Map pipeline stages or tags (Count leads by: Tags).",
    };
  }
  return {
    ...base,
    level: "green",
    message:
      leadTags.length > 0
        ? `Leads counted by ${leadTags.slice(0, 3).join(", ")}${leadTags.length > 3 ? ` +${leadTags.length - 3}` : ""}${stepNote}`
        : `${rows.length} tag${rows.length === 1 ? "" : "s"} mapped`,
  };
}

/** A stage the client added in GHL after onboarding. */
async function checkUnmappedStages(client: Client, share: Share | null = null): Promise<HealthCheck> {
  const base = { id: "unknown_stages", label: "Unrecognised stages" };
  const rows = await db
    .select({ id: pipelineStages.ghlStageId, name: pipelineStages.ghlStageName })
    .from(pipelineStages)
    .where(
      and(
        eq(pipelineStages.clientId, client.id),
        eq(pipelineStages.discoveredFromWebhook, true),
        sql`${pipelineStages.canonicalStage} IS NULL`,
      ),
    );

  if (rows.length === 0) {
    return { ...base, level: "green", message: "None" };
  }
  const member = share && share.holder.id !== client.id;
  return {
    ...base,
    level: "amber",
    message: `${rows.length} stage(s) seen in webhooks but not mapped`,
    hint: member
      ? `This client's stages follow ${share!.holder.name}'s mapping. Map them on ${share!.holder.name}'s Connections page.`
      : "Their transitions ARE being recorded and can be reclassified — map them in Setup.",
  };
}

/**
 * A shared GoHighLevel sub-account: is the split between its clients working?
 *
 * The split is only as good as the tags the users chose and the tag updates
 * GoHighLevel sends, and every way it can go quietly wrong — a lead nobody
 * tagged, a tag renamed, updates stopped — shows here first, worst first.
 */
async function checkShare(client: Client, share: Share): Promise<HealthCheck> {
  const base = { id: "ghl_share", label: "Shared sub-account" };
  const I = share.installationId;
  const H = share.holder;
  const all = shareClients(share);
  const me = all.find((c) => c.id === client.id);
  const window = trailingWindowInclusive(30, client.timezone);
  const untaggedTo = all.find((c) => c.getsUntagged);
  const untaggedName = untaggedTo ? untaggedTo.name : "no one";
  const holderPage = `${H.name}'s Connections page`;

  const [s] = resultRows<{
    recent: number;
    untagged: number;
    both: number;
    unread: number;
    not_split: number;
    waiting: number;
    last_update: string | Date | null;
    moved_late: number;
  }>(
    await db.execute(sql`
      WITH recent AS (
        SELECT h.ghl_contact_id, h.attribution_fetched_at,
               (SELECT c.share_reason FROM contacts c
                 WHERE c.share_installation_id = ${I} AND c.ghl_contact_id = h.ghl_contact_id
                   AND c.share_reason IS NOT NULL LIMIT 1) AS reason
          FROM contacts h
         WHERE h.client_id = ${H.id} AND COALESCE(h.ghl_created_at, h.created_at) >= ${window.startUtc}
      ),
      updates AS (
        SELECT COALESCE(payload->>'contactId', payload->>'contact_id', payload->>'id') AS gid, max(received_at) AS at
          FROM webhook_events
         WHERE client_id = ${H.id} AND event_type = 'ContactTagUpdate' AND received_at > now() - interval '7 days'
         GROUP BY 1
      )
      SELECT (SELECT COUNT(*)::int FROM recent) AS recent,
             (SELECT COUNT(*)::int FROM recent r WHERE r.reason = 'no_tag'
                 AND NOT EXISTS (SELECT 1 FROM updates u WHERE u.gid = r.ghl_contact_id
                                   AND (r.attribution_fetched_at IS NULL OR r.attribution_fetched_at < u.at + interval '10 minutes'))) AS untagged,
             (SELECT COUNT(*)::int FROM recent WHERE reason = 'both_tags') AS both,
             (SELECT COUNT(*)::int FROM recent WHERE reason = 'unread') AS unread,
             (SELECT COUNT(*)::int FROM contacts c WHERE c.client_id = ${H.id} AND c.share_installation_id = ${I}
                 AND c.share_reason IS NULL AND c.created_at < now() - interval '10 minutes') AS not_split,
             /*
              * Every tag update gets one settling re-read at the next hourly
              * sweep, so only one the sweep has already missed is a backlog
              * worth a warning (a bulk retag); anything newer is just queued.
              */
             (SELECT COUNT(*)::int FROM updates u JOIN contacts h ON h.client_id = ${H.id} AND h.ghl_contact_id = u.gid
                 WHERE u.at < now() - interval '70 minutes'
                   AND (h.attribution_fetched_at IS NULL OR h.attribution_fetched_at < u.at + interval '10 minutes')) AS waiting,
             (SELECT max(received_at) FROM webhook_events
                 WHERE client_id = ${H.id} AND event_type = 'ContactTagUpdate') AS last_update,
             (SELECT COUNT(*)::int FROM audit_log a
                 WHERE a.client_id = ${client.id} AND a.action = 'ghl_share.moved' AND a.at >= ${window.startUtc}) AS moved_late
    `),
  );
  const counts = resultRows<{ client_id: string; n: number }>(
    await db.execute(sql`
      SELECT c.client_id::text AS client_id, COUNT(*)::int AS n
        FROM contacts c
       WHERE c.share_installation_id = ${I} AND c.share_counted
         AND COALESCE(c.ghl_created_at, c.created_at) >= ${window.startUtc}
       GROUP BY 1
    `),
  );
  const n = (id: string) => counts.find((r) => r.client_id === id)?.n ?? 0;
  const lastUpdate = s?.last_update ? new Date(s.last_update) : null;
  const hoursSinceUpdate = lastUpdate ? (Date.now() - lastUpdate.getTime()) / 3_600_000 : Infinity;

  const amber = (message: string, hint: string): HealthCheck => ({ ...base, level: "amber", message, hint });
  if (me && me.tags.length === 0 && !me.getsUntagged) {
    return amber(
      "No tag picked for this client yet, so no lead counts here.",
      `Pick its tag under Share this sub-account on ${holderPage}.`,
    );
  }
  if (Number(s?.not_split) > 0) {
    return amber(
      `${s!.not_split} new lead${s!.not_split === 1 ? " is" : "s are"} not split yet, so ${s!.not_split === 1 ? "it counts" : "they count"} nowhere.`,
      `Press Re-split now on ${holderPage}, or wait for the hourly check.`,
    );
  }
  if (Number(s?.waiting) > 0) {
    return amber(
      `${s!.waiting} tag update${s!.waiting === 1 ? " is" : "s are"} waiting to be read from GoHighLevel.`,
      `They're read at the hourly check. Import history on ${H.name} reads them now.`,
    );
  }
  if (Number(s?.recent) > 0 && hoursSinceUpdate > 72) {
    return amber(
      `No tag updates from GoHighLevel for ${Number.isFinite(hoursSinceUpdate) ? `${Math.floor(hoursSinceUpdate / 24)} days` : "a long time"}, while new leads kept arriving. New leads may count for the wrong client.`,
      `Check that the app is still installed on ${H.name}'s sub-account.`,
    );
  }
  if (Number(s?.both) > 0) {
    return amber(
      `${s!.both} lead${s!.both === 1 ? "" : "s"} got two clients' tags at the same time. ${s!.both === 1 ? "It counts" : "They count"} for ${untaggedName}.`,
      "Remove the wrong tag in GoHighLevel.",
    );
  }
  if (Number(s?.unread) > 0) {
    return amber(
      `${s!.unread} lead${s!.unread === 1 ? "" : "s"} couldn't be read from GoHighLevel yet, so their tags are unknown. They count for ${untaggedName} until they are.`,
      `Check the GoHighLevel connection, or import history on ${H.name}.`,
    );
  }
  if (Number(s?.untagged) > 0) {
    return amber(
      `${s!.untagged} of the ${s!.recent} contacts added in the last 30 days have no client's tag. They count for ${untaggedName}.`,
      "Tag them in GoHighLevel, or add the tag they carry under Share this sub-account.",
    );
  }
  if (Number(s?.moved_late) > 0) {
    return amber(
      `${s!.moved_late} lead${s!.moved_late === 1 ? "" : "s"} moved to another client more than 30 days after arriving, and past bookings moved with ${s!.moved_late === 1 ? "it" : "them"}.`,
      "This happens when a past patient of one business becomes a lead for the other.",
    );
  }

  const others = all.filter((c) => c.id !== client.id && c.status !== "archived");
  const ago = lastUpdate ? ` Last tag update ${formatAgo(hoursSinceUpdate)} ago.` : "";
  return {
    ...base,
    level: "green",
    message:
      `Shared with ${others.map((c) => c.name).join(", ")}. Last 30 days: ${n(client.id)} counted here` +
      others.map((c) => `, ${n(c.id)} for ${c.name}`).join("") +
      `.${ago}`,
  };
}

async function checkWebhookAlive(client: Client): Promise<HealthCheck> {
  const base = { id: "webhook", label: "GHL webhook" };

  if (!client.firstWebhookAt) {
    return {
      ...base,
      level: "red",
      message: "No event ever received",
      hint: "The workflow webhook is not installed, or points at the wrong URL. Until it fires, no funnel history is being recorded — and it cannot be backfilled later.",
    };
  }

  const hoursSince = client.lastWebhookAt
    ? (Date.now() - client.lastWebhookAt.getTime()) / 3_600_000
    : Infinity;

  if (hoursSince > WEBHOOK_QUIET_HOURS) {
    return {
      ...base,
      level: "amber",
      message: `Quiet for ${Math.floor(hoursSince)}h`,
      hint: "Normal if the client has had no lead activity. Suspicious if ads are running.",
    };
  }
  return {
    ...base,
    level: "green",
    message: `Last event ${formatAgo(hoursSince)} ago`,
  };
}

/**
 * Meta connectivity across ALL of a client's ad accounts.
 *
 * Each account is checked independently — one broken account among several
 * should read as a specific problem, not drag the whole client to red or hide
 * behind a green. A single unreachable account is amber (partial data); every
 * account unreachable is red.
 */
async function checkMetaToken(client: Client): Promise<HealthCheck> {
  const base = { id: "meta_token", label: "Meta ad accounts" };
  const accounts = await activeAdAccounts(client.id);
  if (accounts.length === 0) {
    return { ...base, level: "red", message: "No ad accounts connected" };
  }

  const results = await Promise.all(
    accounts.map(async (account) => {
      try {
        const meta = metaClientForAccount(account, client.agencyId);
        const acct = await meta.getAdAccount(account.adAccountId);
        return { ok: true as const, name: acct.name ?? account.adAccountId };
      } catch (err) {
        return {
          ok: false as const,
          name: account.accountName ?? account.adAccountId,
          failure: describeFailure(err, "meta"),
          raw: rawText(err),
        };
      }
    }),
  );

  const broken = results.filter((r) => !r.ok);
  if (broken.length === 0) {
    /*
     * 🔴 Reachable today is not the same as reachable next month.
     *
     * An account connected through "Continue with Facebook" carries a USER
     * token, which lasts ~60 days and then stops; the system user token behind
     * a pasted account id never expires. Both read identically above — the API
     * call succeeds — right until the morning it does not.
     *
     * So a token inside its warning window downgrades an otherwise green check
     * to amber while there is still time to act, and one already past its date
     * is red even though the call may still have worked. Re-authorising can
     * need the client rather than the agency, which is why the window is two
     * weeks rather than two days.
     */
    const lapsing = accounts
      .map((a) => ({ account: a, state: tokenExpiryState(a.tokenExpiresAt) }))
      .filter((x) => x.state === "expiring" || x.state === "expired");

    if (lapsing.length > 0) {
      const dead = lapsing.filter((x) => x.state === "expired");
      const worst = dead.length > 0 ? dead : lapsing;
      const names = worst
        .map((x) => x.account.accountName ?? `act_${x.account.adAccountId}`)
        .join(", ");
      const when = worst[0].account.tokenExpiresAt;
      return {
        ...base,
        level: dead.length > 0 ? "red" : "amber",
        message:
          dead.length > 0
            ? `Facebook sign-in expired for ${names}`
            : `Facebook sign-in for ${names} expires ${
                when ? when.toISOString().slice(0, 10) : "soon"
              }`,
        hint: "Press Renew all Facebook sign-ins on this page: one sign-in renews every ad account your Facebook login can see. Spend stops updating when it lapses.",
      };
    }

    return {
      ...base,
      level: "green",
      message:
        accounts.length === 1
          ? results[0].name
          : `${accounts.length} accounts connected`,
    };
  }
  /*
   * 🔴 The hint used to read "Check the system user has access, or the
   * per-account token override."
   *
   * Written when the only reader was us, and it describes OUR shared system
   * user token to an agency that has no relationship with it — an instruction
   * they cannot follow, about infrastructure they should not know exists. The
   * classified cause replaces it: same diagnosis, addressed to whoever is
   * actually reading.
   */
  const shared = sharedFailure(broken.map((b) => b.failure));
  const diagnostic = broken.map((b) => `${b.name}: ${b.raw}`).join(" · ");

  if (broken.length === accounts.length) {
    return {
      ...base,
      level: "red",
      message: shared
        ? shared.message
        : `All ${accounts.length} ad account(s) unreachable`,
      hint: shared?.hint,
      diagnostic,
    };
  }
  return {
    ...base,
    level: "amber",
    message: `${broken.length} of ${accounts.length} accounts unreachable: ${broken
      .map((b) => b.name)
      .join(", ")}`,
    hint: shared
      ? `${shared.hint} That account's spend is missing from the totals until it reconnects.`
      : "That account's spend is missing from the totals until it reconnects.",
    diagnostic,
  };
}

/**
 * Freshness, derived from the SAME state machine the dashboard panels use.
 *
 * Sharing it is the point: a checklist that says "last sync failed" over a
 * dashboard that says the data is current gives the operator two contradictory
 * answers to one question, and they will believe whichever they saw last. Here
 * the shared derivation decides trust, and this function adds the one thing a
 * checklist should say that a chart should not — that runs are failing even
 * though the figures happen to be current.
 *
 * Reads full syncs only, never `*_intraday`: the intraday refresh fires on any
 * page view, so counting it let a page load stand in for the nightly
 * reconciliation — a client someone opens each morning read "synced 4m ago"
 * while the trailing-28-day re-pull had been dead for a week.
 */
async function checkFreshness(
  client: Client,
  platform: AdPlatform,
): Promise<HealthCheck> {
  /*
   * 🔴 Both of these were ternaries on `=== "google"`, so TikTok fell into
   * Meta's else-branch: the TikTok freshness row was labelled "Meta data
   * freshness" and read Meta's `meta_daily` runs. It reported a healthy Meta
   * cron as TikTok's, which is the one answer worse than reporting nothing.
   *
   * The label now comes from the shared map, and the sync kind from
   * `FULL_SYNC_KINDS` — the same record `getAdPipeStatus` reads, so the two
   * halves of this function cannot drift onto different tables again.
   */
  const name = PLATFORM_LABEL[platform];
  const base = { id: `${platform}_fresh`, label: `${name} data freshness` };

  const [pipe, [lastTerminal]] = await Promise.all([
    getAdPipeStatus(client, platform),
    db
      .select({ status: syncRuns.status, error: syncRuns.error, meta: syncRuns.meta })
      .from(syncRuns)
      .where(
        and(
          eq(syncRuns.clientId, client.id),
          inArray(syncRuns.kind, [...FULL_SYNC_KINDS[platform]]),
          sql`${syncRuns.status} <> 'running'`,
        ),
      )
      .orderBy(desc(syncRuns.startedAt))
      .limit(1),
  ]);

  const ago = pipe.hoursSinceSuccess;

  switch (pipe.state) {
    case "not_connected":
      // The token check already reports this as red; saying it twice would make
      // one missing account look like two separate faults.
      return { ...base, level: "amber", message: "No ad account connected" };

    case "backfilling":
      /*
       * Amber, not green and not red. Nothing is broken — a first import is
       * running right now — but there is no data behind this client yet, and
       * green would say there is. The distinction the whole checklist turns on:
       * amber means "we can see it and it says nothing is here", which is
       * exactly true while the first pull is still in flight.
       */
      return {
        ...base,
        level: "amber",
        message: `First ${name} import running`,
        hint: "Started within the last half hour. This resolves itself; re-test in a few minutes.",
      };

    case "never_synced":
      return {
        ...base,
        level: "amber",
        message: "Never fully synced",
        hint: `The trailing-window ${name} reconciliation has not run for this client yet.`,
      };

    case "unreachable": {
      /*
       * 🔴 This read `Last sync failed: ${pipe.lastError}`.
       *
       * `sync_runs.error` is the widest of all these surfaces, because it holds
       * the stringified form of whatever killed the job — a Graph error naming
       * our app id, a Google payload carrying our MCC, or a Postgres failure
       * that was never written for anyone to read. It went out as the headline
       * of a red row.
       */
      const failure = describeStoredFailure(pipe.lastError, platform);
      return {
        ...base,
        level: "red",
        message: failure ? `Last sync failed — ${failure.message}` : "Last sync failed",
        hint: [
          failure?.hint,
          "Nothing has synced successfully since, so the figures on the dashboard are frozen at their last good values.",
        ]
          .filter(Boolean)
          .join(" "),
        diagnostic: pipe.lastError ?? undefined,
      };
    }

    case "stale":
      return {
        ...base,
        level: "amber",
        message: `Last synced ${formatAgo(ago ?? 0)} ago`,
        hint: `The nightly ${name} cron may not be running.`,
      };

    case "live":
      // Current data, but the most recent completed run still failed. Worth an
      // amber here — it is the early warning before it becomes red — while the
      // dashboard correctly keeps showing the numbers without an alarm.
      if (lastTerminal?.status === "failed") {
        // Same redaction as the `unreachable` branch above, and for the same
        // reason — this hint was the raw `sync_runs.error` with nothing around it.
        const failure = describeStoredFailure(lastTerminal.error, platform);
        return {
          ...base,
          level: "amber",
          message: `Synced ${formatAgo(ago ?? 0)} ago, but the last run failed`,
          hint: failure ? `${failure.message}. ${failure.hint ?? ""}`.trim() : undefined,
          diagnostic: lastTerminal.error ?? undefined,
        };
      }
      /*
       * Synced, but Meta would not list the ads. The run succeeds on purpose —
       * spend and results are written, under each ad's stored creative — so
       * this is the only place the failure shows. Left green, a listing that
       * failed night after night would go unseen while new ads piled up
       * unnamed on every creative report.
       */
      const creativeFailures = lastTerminal?.status === "success" ? listedFailures(lastTerminal.meta) : [];
      if (platform === "meta" && creativeFailures.length > 0) {
        const failure = describeStoredFailure(creativeFailures[0], platform);
        return {
          ...base,
          level: "amber",
          message: `Synced ${formatAgo(ago ?? 0)} ago, but Meta did not list the ads`,
          hint: [
            failure?.message,
            "Spend and results are current. New ads show without a name or picture on creative reports until Meta lists them; the nightly sync asks again.",
          ]
            .filter(Boolean)
            .join(". "),
          diagnostic: creativeFailures.join("\n"),
        };
      }
      return { ...base, level: "green", message: `Synced ${formatAgo(ago ?? 0)} ago` };
  }
}

/** The ad-creative lookups a successful Meta run recorded as failed (`sync_runs.meta.creativeFailures`). */
function listedFailures(meta: unknown): string[] {
  const failures = (meta as { creativeFailures?: unknown } | null)?.creativeFailures;
  return Array.isArray(failures) ? failures.filter((f): f is string => typeof f === "string") : [];
}

const checkMetaFreshness = (client: Client) => checkFreshness(client, "meta");

/**
 * Google Ads connectivity across all of a client's linked customer accounts —
 * the sibling of `checkMetaToken`. One unreachable account among several is
 * amber (partial data); every account unreachable is red.
 */
async function checkGoogleToken(
  client: Client,
  accounts: GoogleAdAccount[],
): Promise<HealthCheck> {
  const base = { id: "google_token", label: "Google Ads accounts" };
  if (accounts.length === 0) {
    return { ...base, level: "red", message: "No ad accounts connected" };
  }

  const results = await Promise.all(
    accounts.map(async (account) => {
      try {
        const google = googleClientForAccount(account, client.agencyId);
        const info = await google.getCustomer(account.customerId);
        return { ok: true as const, name: info.descriptiveName ?? account.customerId };
      } catch (err) {
        return {
          ok: false as const,
          name: account.accountName ?? account.customerId,
          failure: describeFailure(err, "google"),
          raw: rawText(err),
        };
      }
    }),
  );

  const broken = results.filter((r) => !r.ok);
  if (broken.length === 0) {
    return {
      ...base,
      level: "green",
      message:
        accounts.length === 1
          ? results[0].name
          : `${accounts.length} accounts connected`,
    };
  }

  /*
   * 🔴 The worst of the three old hints: "Check the MCC link is accepted, the
   * developer token is valid, or the per-account refresh token override."
   *
   * Every noun in it is ours. The MCC is our manager account, the developer
   * token is our Google Ads API credential, and one agency abusing it suspends
   * everyone — which makes its approval state exactly the thing not to narrate
   * to tenants. Google's own error bodies compound it: `google/client.ts`
   * interpolates the entire response, and those payloads carry `loginCustomerId`
   * verbatim.
   */
  const shared = sharedFailure(broken.map((b) => b.failure));
  const diagnostic = broken.map((b) => `${b.name}: ${b.raw}`).join(" · ");

  if (broken.length === accounts.length) {
    return {
      ...base,
      level: "red",
      message: shared
        ? shared.message
        : `All ${accounts.length} account(s) unreachable`,
      hint: shared?.hint,
      diagnostic,
    };
  }
  return {
    ...base,
    level: "amber",
    message: `${broken.length} of ${accounts.length} accounts unreachable: ${broken
      .map((b) => b.name)
      .join(", ")}`,
    hint: shared
      ? `${shared.hint} That account's spend is missing from the totals until it reconnects.`
      : "That account's spend is missing from the totals until it reconnects.",
    diagnostic,
  };
}

const checkGoogleFreshness = (client: Client) => checkFreshness(client, "google");

/**
 * TikTok advertiser connectivity — the third sibling of `checkMetaToken`.
 *
 * ── 🔴 Why a revoked TikTok grant reads differently ───────────────────
 *
 * Meta's version warns on an approaching expiry, because a "Continue with
 * Facebook" token lapses after ~60 days. TikTok tokens do not expire and there
 * is no refresh token, so there is no date to warn about and no amber window to
 * act inside — the connection is either live or it was revoked, with nothing in
 * between and no notice.
 *
 * That makes the reachability call the ONLY warning that exists here, which is
 * why TikTok error 40105 is named explicitly rather than folded into a generic
 * "unreachable": it means the authorizing user lost access to the advertiser,
 * and the fix is a person re-authorizing, not a retry.
 */
async function checkTiktokToken(
  client: Client,
  accounts: TiktokAdAccount[],
): Promise<HealthCheck> {
  const base = { id: "tiktok_token", label: "TikTok advertisers" };
  if (accounts.length === 0) {
    return { ...base, level: "red", message: "No advertisers connected" };
  }

  const results = await Promise.all(
    accounts.map(async (account) => {
      const name = account.advertiserName ?? account.advertiserId;
      const token = decryptNullable(account.accessTokenEncrypted);
      const failed = (err: unknown, revoked: boolean) => ({
        ok: false as const,
        name,
        revoked,
        failure: describeFailure(err, "tiktok"),
        raw: rawText(err),
      });
      if (!token) return failed("No TikTok access token.", false);
      try {
        const info = await new TiktokClient(token).getAdvertiser(account.advertiserId);
        if (!info) {
          return failed("Advertiser not visible to this authorization", true);
        }
        return { ok: true as const, name: info.advertiser_name ?? name };
      } catch (err) {
        // 40105 is documented and specific; everything else stays generic on
        // purpose, because a wrong classification sends the operator to
        // re-authorize an account that was merely rate-limited.
        return failed(err, err instanceof TiktokApiError && err.isAuth);
      }
    }),
  );

  const broken = results.filter((r) => !r.ok);
  if (broken.length === 0) {
    return {
      ...base,
      level: "green",
      message:
        accounts.length === 1
          ? results[0].name
          : `${accounts.length} advertisers connected`,
    };
  }

  /*
   * The revoked wording is kept as a special case rather than folded into the
   * classifier, because it is the one TikTok failure whose CAUSE is worth
   * spelling out: tokens here never expire and there is no refresh, so a
   * revocation arrives with no warning and looks exactly like an outage.
   */
  const shared = sharedFailure(broken.map((b) => b.failure));
  const hint = broken.some((b) => b.revoked)
    ? "The TikTok account that authorised this lost access to the advertiser. Reconnect with Continue with TikTok on the setup page."
    : (shared?.hint ??
      "That advertiser's spend is missing from the totals until it reconnects.");
  const diagnostic = broken.map((b) => `${b.name}: ${b.raw}`).join(" · ");

  if (broken.length === accounts.length) {
    return {
      ...base,
      level: "red",
      message: `All ${accounts.length} advertiser(s) unreachable`,
      hint,
      diagnostic,
    };
  }
  return {
    ...base,
    level: "amber",
    message: `${broken.length} of ${accounts.length} advertisers unreachable: ${broken
      .map((b) => b.name)
      .join(", ")}`,
    hint,
    diagnostic,
  };
}

const checkTiktokFreshness = (client: Client) => checkFreshness(client, "tiktok");

/**
 * The check the old spreadsheet most needed and did not have.
 *
 * Leads arriving with zero spend, or spend with no leads at all, are both
 * incoherent states that indicate a broken feed rather than a bad month.
 */
/**
 * Spend on every platform this client actually runs, with the currency each
 * reports in.
 *
 * 🔴 Three separate reads rather than one sum, for two reasons that both bite.
 *
 * `fb_daily_metrics` stores the SAME money at up to three levels — account,
 * campaign and ad — so an unfiltered SUM reports two to three times the real
 * spend, and the figure moves whenever the mix of levels the last sync wrote
 * changes. Every other query in the app filters to `campaign`; this one now
 * does too.
 *
 * And the currencies are not interchangeable. A client running Meta in GBP and
 * Google in USD has no single total, so the caller is handed the parts and
 * decides what can honestly be added.
 */
async function platformSpend(
  client: Client,
  window: { startKey: string },
): Promise<{ platform: AdPlatform; spend: number; currency: string }[]> {
  const [meta, google, tiktok] = await Promise.all([
    db
      .select({ spend: sql<string>`COALESCE(SUM(${fbDailyMetrics.spend}), 0)` })
      .from(fbDailyMetrics)
      .where(
        and(
          eq(fbDailyMetrics.clientId, client.id),
          // The level filter. Without it the same spend is counted once per level.
          eq(fbDailyMetrics.level, "campaign"),
          gte(fbDailyMetrics.date, window.startKey),
        ),
      ),
    db
      .select({
        spend: sql<string>`COALESCE(SUM(${googleDailyMetrics.spend}), 0)`,
        currency: sql<string | null>`MAX(${googleDailyMetrics.currency})`,
      })
      .from(googleDailyMetrics)
      .where(
        and(
          eq(googleDailyMetrics.clientId, client.id),
          gte(googleDailyMetrics.date, window.startKey),
        ),
      ),
    db
      .select({
        spend: sql<string>`COALESCE(SUM(${tiktokDailyMetrics.spend}), 0)`,
        currency: sql<string | null>`MAX(${tiktokDailyMetrics.currency})`,
      })
      .from(tiktokDailyMetrics)
      .where(
        and(
          eq(tiktokDailyMetrics.clientId, client.id),
          gte(tiktokDailyMetrics.date, window.startKey),
        ),
      ),
  ]);

  const fallback = client.metaCurrency ?? "USD";
  return (
    [
      { platform: "meta" as const, spend: Number(meta[0]?.spend ?? 0), currency: fallback },
      {
        platform: "google" as const,
        spend: Number(google[0]?.spend ?? 0),
        currency: google[0]?.currency ?? fallback,
      },
      {
        platform: "tiktok" as const,
        spend: Number(tiktok[0]?.spend ?? 0),
        currency: tiktok[0]?.currency ?? fallback,
      },
    ]
      // A platform with no rows is not connected, or not spending; either way it
      // contributes nothing and naming it would only add noise.
      .filter((p) => p.spend > 0)
  );
}

/**
 * Render the spend side of the verdict without ever adding two currencies.
 *
 * One currency across the contributing platforms is one figure. More than one
 * is reported side by side — a client running Meta in GBP and Google in USD is
 * owed two numbers, not an invented third.
 */
function describeSpend(
  parts: { platform: AdPlatform; spend: number; currency: string }[],
): string {
  const currencies = new Set(parts.map((p) => p.currency));
  if (currencies.size <= 1) {
    const total = parts.reduce((a, p) => a + p.spend, 0);
    return formatCurrency(total, parts[0]?.currency ?? "USD");
  }
  return parts
    .map((p) => `${formatCurrency(p.spend, p.currency)} ${PLATFORM_LABEL[p.platform]}`)
    .join(" + ");
}

/**
 * Do the money and the leads tell the same story?
 *
 * The check named in the plan after the exact corruption in the source sheet:
 * 25 leads recorded against $0.00 spend, sitting unremarked for two months.
 *
 * 🔴 It reads EVERY platform, not just Meta. A client running Google or TikTok
 * has no `fb_daily_metrics` rows at all, so a Meta-only sum reads zero and this
 * check would report "N leads recorded against $0.00 spend" — a red alarm, and
 * suppressed cost metrics, on a client whose pipes are all working. Crying wolf
 * here is not a lesser failure than missing the real thing; it is how people
 * learn to scroll past the checklist.
 */
/** Who counts as an ad lead for a health check: the client's own rule, or any ad id. */
function adLeadRule(client: Client): SQL {
  const own = paidLeadPredicate({ mode: client.paidLeadFilter, tag: client.paidLeadTag });
  return own ? sql`(${own} OR ${FROM_AD})` : FROM_AD;
}

async function checkSpendLeadCoherence(client: Client): Promise<HealthCheck> {
  const base = { id: "coherence", label: "Spend / lead coherence" };
  const window = trailingWindowInclusive(30, client.timezone);

  const [parts, leadRows] = await Promise.all([
    platformSpend(client, window),
    /*
     * This client's own funnel only, through the ledger relation: tag rows or
     * pipeline rows by its mode, and in a shared sub-account only the people
     * the split gives it. Every lead, ad or not — plus ad leads booked straight
     * from a calendar, which never enter New lead, whether an ad id or the
     * client's lead tag says they came from an ad: without them a client whose
     * ads fill its calendar read "zero leads reached the CRM".
     */
    db
      .execute(sql`
        SELECT COUNT(DISTINCT st.opportunity_id)::int AS leads
          FROM ${leadLedger(client.id, window, adLeadRule(client))} st
         WHERE st.to_canonical::text = 'new_lead'
      `)
      .then((r) => resultRows<{ leads: number }>(r)),
  ]);

  // Positivity only — safe across currencies in a way a comparison would not be.
  const spending = parts.length > 0;
  const leads = Number(leadRows[0]?.leads ?? 0);

  if (!spending && leads === 0) {
    return {
      ...base,
      level: "amber",
      message: "No spend and no leads in 30 days — ads appear paused",
      hint: "This is a deliberate 'nothing is happening' state, not an error.",
    };
  }
  if (!spending && leads > 0) {
    return {
      ...base,
      level: "red",
      message: `${leads} leads recorded against no spend on any platform`,
      hint: "Either an ad platform's spend feed is broken, or these leads are not paid-acquired. Cost-per metrics are being suppressed until this resolves.",
    };
  }
  if (spending && leads === 0) {
    return {
      ...base,
      level: "amber",
      message: `${describeSpend(parts)} spent, zero leads reached the CRM`,
      hint: "Check the lead form, the landing page, and that the GHL workflow is firing.",
    };
  }
  return {
    ...base,
    level: "green",
    message: `${describeSpend(parts)} spend, ${leads} leads`,
  };
}

/**
 * Do more leads reach a later stage than ever entered the first one?
 *
 * 🔴 The number this exists to stop the dashboard printing with a straight
 * face. Measured on the live gg-ads book, the default 30-day view rendered:
 *
 *     New Leads 2 · Appointments 16 · Book % 800.0% · CP-LEAD $1,365.10
 *
 * while Meta reported 15 leads for the same window. Nothing was broken and
 * nothing was miscalculated — `appointment_booked / new_lead` is exactly 8.0.
 * The denominator is simply not the population the numerator came from: this
 * client's ads drive to a calendar, so a paid lead lands in GoHighLevel already
 * sitting in "Appointment Booked" and never passes through a stage mapped to
 * `new_lead`. Of the paid leads first seen in that window, 18 entered at
 * `appointment_booked` and 0 at `new_lead`.
 *
 * An ad lead like those now counts when its card arrives (`leadArrivals`), so
 * what still fires this is people the paid rule doesn't recognise arriving
 * below New lead: no campaign id or lead tag on them, or a client counting
 * every lead whose bookings come from elsewhere.
 *
 * A booking rate above 100% is not a good month. It is the funnel telling us
 * its own top is missing, and every lead-denominated figure — cost per lead,
 * booking rate, opt-in rate — is unusable while it holds. Amber rather than
 * red, because the ad and CRM pipes are both healthy; what is wrong is the
 * shape of the mapping, and the fix is a stage mapping rather than a
 * reconnection.
 *
 * Counted through `getFunnelCounts`, deliberately — the same query the
 * dashboard renders from, under the client's own paid-lead filter. A check
 * with its own hand-rolled count could disagree with the screen it is
 * describing, which would make it worse than no check.
 */
async function checkFunnelShape(client: Client): Promise<HealthCheck> {
  const base = { id: "funnel_shape", label: "Funnel shape" };
  const window = trailingWindowInclusive(30, client.timezone);
  const funnel = await getFunnelCounts(client.id, window, undefined, {
    mode: client.paidLeadFilter,
    tag: client.paidLeadTag,
  });

  const leads = funnel.new_lead;
  const appts = funnel.appointment_booked;

  // Nothing happened. `checkSpendLeadCoherence` owns that story; saying it
  // twice would train someone to skim the list.
  if (leads === 0 && appts === 0) {
    return { ...base, level: "green", message: "No funnel activity in 30 days" };
  }

  // A few more bookings than new leads is ordinary (`LEAD_SLACK`); a multiple isn't.
  if (!funnelCoherence(funnel).leadsRecorded) {
    return {
      ...base,
      level: "amber",
      message:
        leads === 0
          ? `${appts} appointments but no lead ever entered the first stage`
          : `${appts} appointments against ${leads} leads — a ${Math.round((appts / leads) * 100)}% booking rate`,
      hint: "People are booking without passing New Lead and without being recognised as ad leads, so they don't count as leads. Check the ads pass campaign IDs or the lead tag is applied, or map the stage they land in to New Lead. Cost per lead and booking rate are not meaningful until then.",
    };
  }

  return {
    ...base,
    level: "green",
    message: `${leads} leads, ${appts} appointments`,
  };
}

/**
 * Is UTM attribution actually reaching contacts, on any platform they run?
 *
 * GHL does not natively store ad-platform ids, so per-campaign cost breakdowns
 * depend entirely on URL parameters being present on the live ads. A setup that
 * was intended but never applied looks exactly like a client with no campaigns.
 */
async function checkAttribution(client: Client): Promise<HealthCheck> {
  const base = { id: "attribution", label: "Campaign attribution" };
  const window = trailingWindowInclusive(30, client.timezone);

  /*
   * 🔴 Any platform's campaign id counts. `parseAttribution` routes each id
   * to EXACTLY ONE platform's column — a Google lead's campaign id lands in
   * `google_campaign_id` and deliberately never in `meta_campaign_id`,
   * because guessing would move that lead's whole pipeline value to the
   * wrong platform's cost-per-lead. Counting only the Meta column therefore
   * reported a perfectly attributed Google client as entirely unattributed,
   * under a hint telling them to add URL parameters they already had.
   *
   * Through FUNNEL_CONTACTS: in a shared sub-account, only this client's people.
   */
  const [row] = resultRows<{ total: number; attributed: number }>(
    await db.execute(sql`
      SELECT COUNT(*)::int AS total,
             COUNT(COALESCE(c.meta_campaign_id, c.google_campaign_id, c.tiktok_campaign_id))::int AS attributed
        FROM ${FUNNEL_CONTACTS} c
       WHERE c.client_id = ${client.id} AND c.created_at >= ${window.startUtc}
    `),
  );

  const total = Number(row?.total ?? 0);
  const attributed = Number(row?.attributed ?? 0);

  if (total === 0) {
    return { ...base, level: "amber", message: "No contacts in the last 30 days" };
  }
  if (attributed === 0) {
    return {
      ...base,
      level: "amber",
      message: `0 of ${total} contacts carry a campaign id`,
      hint: "Add URL parameters to the ads (campaign_id, ad_id, ad_group_id). Without them, totals are accurate but per-campaign cost cannot be split.",
    };
  }
  const pct = Math.round((attributed / total) * 100);
  return {
    ...base,
    level: pct >= 60 ? "green" : "amber",
    message: `${attributed} of ${total} contacts attributed (${pct}%)`,
    hint: pct < 60 ? "Leads predating the UTM setup stay unattributed." : undefined,
  };
}

/**
 * Is the AD id reaching contacts — the one thing creative-level revenue needs?
 *
 * Deliberately separate from `checkAttribution`, which passes on a campaign id.
 * These are different pipes with different fixes and different consequences:
 *
 *   · campaign id missing → per-campaign cost cannot be split
 *   · **ad id missing → "which creative brings customers" cannot be answered at
 *     all**, and the creative grid's revenue column stays withheld
 *
 * Folding the second into the first would let a client see a green
 * "attribution" tick while the strongest thing in the product silently computes
 * nothing — which is exactly the class of silent gap this checklist exists for.
 *
 * Measured live on 2026-08-12: 1 of 1,595 contacts carried an ad id, and 0 of 64
 * closed-won deals did. So this reads red today, correctly.
 *
 * Amber, not red, when nothing is running: no leads means no evidence either way.
 */
async function checkAdAttribution(client: Client): Promise<HealthCheck> {
  const base = { id: "ad_attribution", label: "Ad-level attribution" };
  const window = trailingWindowInclusive(30, client.timezone);

  const [row] = resultRows<{ total: number; withAd: number }>(
    await db.execute(sql`
      SELECT COUNT(*)::int AS total, COUNT(c.meta_ad_id)::int AS "withAd"
        FROM ${FUNNEL_CONTACTS} c
       WHERE c.client_id = ${client.id} AND c.created_at >= ${window.startUtc}
    `),
  );

  const total = Number(row?.total ?? 0);
  const withAd = Number(row?.withAd ?? 0);

  if (total === 0) {
    return { ...base, level: "amber", message: "No contacts in the last 30 days" };
  }

  const hint =
    "GoHighLevel has no native field for a Meta ad id. Add ad_id={{ad.id}} to each ad's URL parameters — leads already in the system cannot be traced retroactively.";

  if (withAd === 0) {
    return {
      ...base,
      level: "red",
      message: `0 of ${total} leads carry an ad id`,
      hint: `${hint} Until then, per-creative revenue and cost-per-customer cannot be computed.`,
    };
  }

  const pct = Math.round((withAd / total) * 100);
  return {
    ...base,
    level: pct >= 60 ? "green" : "amber",
    message: `${withAd} of ${total} leads carry an ad id (${pct}%)`,
    hint: pct < 60 ? hint : undefined,
  };
}

/**
 * Are closed deals carrying a value?
 *
 * Without this, revenue and ROAS quietly report dashes and nobody learns why.
 * That is precisely the failure this whole product replaced — a report that
 * silently stopped populating and went unnoticed for months — so an operational
 * gap that empties a headline metric has to be visible as a broken pipe, not
 * inferred from an absence.
 *
 * Verified live on 2026-08-12: 43 of 64 closed-won opportunities carried a
 * value, and **none created since March did**. A 90-day window therefore reads
 * red today, which is the correct and useful answer.
 *
 * Amber rather than red for partial coverage: some deals genuinely have no
 * monetary value (a referral, a comp), so a mixed picture is a nudge, not a
 * fault. Zero coverage with real closes is a fault.
 */
async function checkDealValues(client: Client): Promise<HealthCheck> {
  const base = { id: "deal_values", label: "Deal values recorded" };
  const window = trailingWindowInclusive(90, client.timezone);

  // A tag says "won", never for how much — so there is nothing to check.
  if (client.crmMappingMode === "tags") {
    return {
      ...base,
      level: "green",
      message: "Not tracked — this client counts leads by tags, which carry no deal value",
    };
  }

  const [row] = resultRows<{ won: number; valued: number }>(
    await db.execute(sql`
      SELECT COUNT(DISTINCT o.id)::int AS won,
             COUNT(DISTINCT o.id) FILTER (WHERE o.monetary_value > 0)::int AS valued
        FROM ${FUNNEL_TRANSITIONS} st
        JOIN opportunities o ON o.id = st.opportunity_id
       WHERE st.client_id = ${client.id}
         AND st.to_canonical::text = 'closed_won'
         AND st.changed_at >= ${window.startUtc}
    `),
  );

  const won = Number(row?.won ?? 0);
  const valued = Number(row?.valued ?? 0);

  if (won === 0) {
    // Nothing closed is a sales outcome, not a tracking fault.
    return { ...base, level: "green", message: "No closed deals in the last 90 days" };
  }
  if (valued === 0) {
    return {
      ...base,
      level: "red",
      message: `0 of ${won} closed deals have a value`,
      hint: "Revenue and ROAS cannot be computed. Set the opportunity value in GoHighLevel when marking a deal won — no amount of syncing can recover a value that was never entered.",
    };
  }
  const pct = Math.round((valued / won) * 100);
  return {
    ...base,
    level: pct >= 80 ? "green" : "amber",
    message: `${valued} of ${won} closed deals valued (${pct}%)`,
    hint:
      pct < 80
        ? "Revenue and ROAS understate by the missing share. The dashboard labels the coverage rather than presenting a partial figure as the total."
        : undefined,
  };
}

function formatAgo(hours: number): string {
  if (!Number.isFinite(hours)) return "never";
  if (hours < 1) return `${Math.max(1, Math.floor(hours * 60))}m`;
  if (hours < 48) return `${Math.floor(hours)}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** The client-list badge: one level, and in a few words why when it isn't green. */
export interface QuickHealth {
  level: HealthLevel;
  /**
   * Short enough for a badge: "2 stages to map", "CRM quiet 4d". Null when
   * green. Only the reasons at the worst level are given: "2 stages to map"
   * beside a red badge would name the lesser problem and hide the real one.
   */
  reason: string | null;
}

/**
 * Cheap health for the client-list badge — indexed counts, no external API
 * calls. The full checklist (runHealthChecks) does the live verification.
 */
export async function quickHealth(client: Client): Promise<HealthLevel> {
  return (await quickHealthReport(client)).level;
}

/**
 * The CRM-mapping rows of the checklist, reduced to one finding for the badge.
 *
 * 🔴 The same rules as `checkStageMapping` and `checkUnmappedStages` (pipeline
 * mode) or `checkTagMapping` (tags mode). The badge said "Live" over a client
 * whose Connections page said a stage needed mapping, because it never looked:
 * the list and the client's own checklist disagreeing about the same facts is
 * the one thing the badge must not do.
 */
async function crmMappingIssue(
  client: Client,
): Promise<{ level: "red" | "amber"; reason: string } | null> {
  if (client.crmMappingMode === "tags") {
    if (client.tagLeadEveryContact) return null;
    const [row] = resultRows<{ tags: number }>(
      await db.execute(sql`
        SELECT COUNT(*)::int AS tags
          FROM ${tagStageMappings}
         WHERE ${tagStageMappings.clientId} = ${client.id}
      `),
    );
    return Number(row?.tags ?? 0) === 0 ? { level: "amber", reason: "No lead tags mapped" } : null;
  }

  const required = sql.join(
    REQUIRED_CANONICAL_STAGES.map((s) => sql`${s}`),
    sql`, `,
  );
  const [row] = resultRows<{ total: number; discovered: number; required_mapped: number }>(
    await db.execute(sql`
      SELECT COUNT(*)::int AS total,
             (COUNT(*) FILTER (WHERE discovered_from_webhook AND canonical_stage IS NULL))::int
               AS discovered,
             (COUNT(DISTINCT canonical_stage)
                FILTER (WHERE canonical_stage::text IN (${required})))::int AS required_mapped
        FROM ${pipelineStages}
       WHERE ${pipelineStages.clientId} = ${client.id}
    `),
  );
  if (Number(row?.total ?? 0) === 0) return { level: "red", reason: "Stages not mapped yet" };
  // A required step with no stage bound, plus a stage GHL sent that nobody mapped.
  const toMap =
    REQUIRED_CANONICAL_STAGES.length -
    Number(row?.required_mapped ?? 0) +
    Number(row?.discovered ?? 0);
  return toMap > 0
    ? { level: "amber", reason: `${toMap} stage${toMap === 1 ? "" : "s"} to map` }
    : null;
}

export async function quickHealthReport(client: Client): Promise<QuickHealth> {
  let ghlConnected =
    client.ghlAuthMethod === "oauth"
      ? Boolean(client.ghlLocationId)
      : Boolean(client.ghlTokenEncrypted);
  // A member of a shared sub-account is connected while the holder's app is.
  if (!ghlConnected && client.ghlShareInstallationId) {
    const [inst] = resultRows<{ live: boolean }>(
      await db.execute(
        sql`SELECT (uninstalled_at IS NULL) AS live FROM ghl_installations WHERE id = ${client.ghlShareInstallationId}`,
      ),
    );
    ghlConnected = Boolean(inst?.live);
  }

  /*
   * 🔴 Any ad platform, not just Meta.
   *
   * This counted Meta ad accounts alone, so a client running Google or TikTok
   * carried a permanent red dot on the agency's client list — beside a working
   * account, with no setup step that could ever clear it. It is a separate
   * function from `runHealthChecks` for speed, which is fine; reaching a
   * DIFFERENT verdict about the same facts is not, because the list and the
   * detail page then contradict each other in front of the operator.
   *
   * Still one round trip: each platform's live-account count and, for Google
   * and TikTok, which stamp their own account rows, the OLDEST
   * `last_synced_at` among those accounts and how many have none. Meta's time
   * is on the client row, already in hand. Every arm aggregates without a
   * GROUP BY, so each returns its one row even for a platform with no accounts
   * at all.
   *
   * 🔴 `MIN`, not `MAX`. Each sync stamps an account when that account's own
   * pull succeeds, but ends the run failed if any account failed — and the
   * checklist's freshness row dates the platform from its last run that
   * succeeded. So a platform is as fresh as its stalest account, and `MAX`
   * let a healthy account vouch for a dead one beside it. `MIN` skips NULLs,
   * which is why `unsynced` is counted apart: an account that has never synced
   * would otherwise vanish behind a sibling that has.
   *
   * TikTok's arm keeps `activeTiktokAccounts`'s rule — anything not `removed` —
   * because that is what the checklist counts; Meta and Google keep `active`,
   * as theirs do.
   */
  const accountsQuery = db.execute<{
    platform: string;
    count: number;
    synced: Date | string | null;
    unsynced: number;
  }>(sql`
      SELECT 'meta' AS platform, COUNT(*)::int AS count,
             NULL::timestamptz AS synced, 0 AS unsynced
        FROM ${metaAdAccounts}
       WHERE ${metaAdAccounts.clientId} = ${client.id}
         AND ${metaAdAccounts.status} = 'active'
    UNION ALL
      SELECT 'google', COUNT(*)::int, MIN(${googleAdAccounts.lastSyncedAt}),
             (COUNT(*) - COUNT(${googleAdAccounts.lastSyncedAt}))::int
        FROM ${googleAdAccounts}
       WHERE ${googleAdAccounts.clientId} = ${client.id}
         AND ${googleAdAccounts.status} = 'active'
    UNION ALL
      SELECT 'tiktok', COUNT(*)::int, MIN(${tiktokAdAccounts.lastSyncedAt}),
             (COUNT(*) - COUNT(${tiktokAdAccounts.lastSyncedAt}))::int
        FROM ${tiktokAdAccounts}
       WHERE ${tiktokAdAccounts.clientId} = ${client.id}
         AND ${tiktokAdAccounts.status} <> 'removed'
  `);
  // Two statements, sent together: still one round trip's wait per client.
  const [accounts, crm] = await Promise.all([accountsQuery, crmMappingIssue(client)]);
  const rows = accounts.rows ?? [];
  const on = (platform: string) => rows.find((r) => r.platform === platform);
  const count = (platform: string) => Number(on(platform)?.count ?? 0);

  const connectedAccounts = count("meta") + count("google") + count("tiktok");

  const red: string[] = [];
  const amber: string[] = [];
  if (!ghlConnected) red.push("CRM not connected");
  if (connectedAccounts === 0) red.push("No ad account connected");
  // The irreplaceable pipe: connected but never heard from is not a green state.
  if (ghlConnected && !client.firstWebhookAt) red.push("No CRM events yet");
  if (crm) (crm.level === "red" ? red : amber).push(crm.reason);

  // The checklist's webhook row, same threshold: quiet is amber, not broken.
  if (client.firstWebhookAt) {
    const quietHours = client.lastWebhookAt
      ? (Date.now() - new Date(client.lastWebhookAt).getTime()) / 3_600_000
      : Infinity;
    if (quietHours > WEBHOOK_QUIET_HOURS) {
      amber.push(Number.isFinite(quietHours) ? `CRM quiet ${formatAgo(quietHours)}` : "CRM quiet");
    }
  }

  const verdict = (): QuickHealth =>
    red.length > 0
      ? { level: "red", reason: red.slice(0, 2).join(" · ") }
      : amber.length > 0
        ? { level: "amber", reason: amber.slice(0, 2).join(" · ") }
        : { level: "green", reason: null };

  if (connectedAccounts === 0) return verdict();

  /*
   * 🔴 Stale by the WORST platform the client has, as `runHealthChecks` takes
   * its overall from the worst row — not by the newest sync across them.
   *
   * Newest is right for a header timestamp: one line over several pipes can
   * only say when the client's figures last moved, and that is what
   * `newestAdSync` gives the board. It is wrong for a verdict. This dot took the
   * newest, so a client whose Meta pipe had been dead for three days, beside a
   * Google sync running hourly, sat green on the client list while its own
   * checklist — a freshness row per platform — said amber. The list and the
   * detail page disagreeing about the same facts is the one thing this
   * function must not do.
   *
   * One time per platform the client has. Meta's is `client.lastSyncedAt`,
   * which only the Meta sync writes and which outlives a removed account, so it
   * counts only while Meta has an active one: a stamp left behind by a detached
   * account must not drag a healthy TikTok-only client amber over a pipe that
   * no longer exists. Google's and TikTok's is their oldest account's, and none
   * while any account has never synced. No time is never synced, and never
   * synced is infinitely stale.
   */
  const hoursSince = (at: Date | string | null) =>
    at ? (Date.now() - new Date(at).getTime()) / 3_600_000 : Infinity;
  const ages: number[] = [];
  if (count("meta") > 0) ages.push(hoursSince(client.lastSyncedAt));
  for (const platform of ["google", "tiktok"]) {
    const row = on(platform);
    if (!row || count(platform) === 0) continue;
    ages.push(Number(row.unsynced) > 0 ? Infinity : hoursSince(row.synced));
  }
  // Never empty: `connectedAccounts` above is the sum of these same counts.
  const staleHours = Math.max(...ages);
  if (staleHours > 36) {
    amber.push(Number.isFinite(staleHours) ? `Ad data ${formatAgo(staleHours)} old` : "Ads not synced yet");
  }
  return verdict();
}
