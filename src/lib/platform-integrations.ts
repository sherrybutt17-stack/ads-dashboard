import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { db } from "@/db";
import {
  agencies,
  clients,
  ghlInstallations,
  googleAdAccounts,
  metaAdAccounts,
  tiktokAdAccounts,
  type Client,
  type GoogleAdAccount,
  type MetaAdAccount,
  type TiktokAdAccount,
} from "@/db/schema";
import { quickHealth, type HealthLevel } from "@/lib/health";
import { tokenExpiryState } from "@/lib/meta/oauth";
import { decryptNullable } from "@/lib/crypto";
import type {
  ClientIntegrations,
  ConnectionItem,
  IntegrationKind,
  IntegrationsOverview,
} from "@/lib/integrations-shared";

/**
 * Platform admin: every connected account, per client, in the agencies a
 * platform member may see.
 *
 * 🔴 Read-only, like `platform-admin.ts`: SELECTs against our own database and
 * nothing else. No provider is called, so opening the page costs no API quota
 * and cannot trip a rate limit for a tenant — the states below come from what
 * the syncs and webhooks last recorded.
 *
 * 🔴 ONE verdict per client, for both platform pages. `clientVerdict` decides
 * whether a client needs attention, and the Agencies page counts with the same
 * function, so the two pages can never disagree about how many clients are in
 * trouble. A client needs attention when ANY of these holds:
 *   - quick health is red (the client list's own badge);
 *   - a connection is Broken: a Facebook sign-in that expired, a TikTok sync
 *     that failed, a GoHighLevel app that was uninstalled, a CRM that has
 *     never sent an event;
 *   - its CRM has been silent for over three days.
 * The first version read only quick health and silence, which never look at a
 * token's expiry, a TikTok error or an install's state — so a row could list a
 * red "Broken" connection under a green "OK".
 *
 * 🔴 Scoped in SQL. A member limited to some agencies gets only those
 * agencies' clients, and only those clients' accounts and app installs, from
 * the database. Nothing of another agency's is read and then filtered out.
 */

/** A CRM connection is "silent" after this long without a webhook. */
const SILENT_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
/** An ad account not synced for this long is behind (matches quickHealth). */
const STALE_AFTER_MS = 36 * 60 * 60 * 1000;

/**
 * What is wrong with a broken client, in a few words each. Summaries count
 * clients by these, so each is one fixed string.
 */
export const PROBLEM = {
  crmMissing: "GoHighLevel not connected",
  crmUninstalled: "GoHighLevel app uninstalled",
  crmNeverHeard: "GoHighLevel never sent an event",
  metaExpired: "Facebook sign-in expired",
  tiktokFailed: "TikTok sync failed",
  adsMissing: "No ad account connected",
  adsPaused: "Every ad account paused",
  healthRed: "Health check failed",
} as const;

/** The client fields a verdict reads. */
export type VerdictClient = Pick<
  Client,
  | "id"
  | "ghlLocationId"
  | "ghlLocationName"
  | "ghlAuthMethod"
  | "ghlTokenEncrypted"
  | "ghlShareInstallationId"
  | "firstWebhookAt"
  | "lastWebhookAt"
  | "lastSyncedAt"
  | "alertWebhookEncrypted"
  | "alertsEnabled"
>;
export type VerdictMetaAccount = Pick<
  MetaAdAccount,
  "adAccountId" | "accountName" | "status" | "tokenExpiresAt" | "lastSyncedAt"
>;
export type VerdictGoogleAccount = Pick<GoogleAdAccount, "customerId" | "accountName" | "status" | "lastSyncedAt">;
export type VerdictTiktokAccount = Pick<
  TiktokAdAccount,
  "advertiserId" | "advertiserName" | "status" | "lastSyncedAt" | "lastError"
>;
export interface VerdictInstall {
  id: string;
  clientId: string | null;
  locationName: string | null;
  uninstalledAt: Date | null;
}

export interface VerdictInput {
  client: VerdictClient;
  /** The client's ad accounts, removed ones left out. */
  meta: readonly VerdictMetaAccount[];
  google: readonly VerdictGoogleAccount[];
  tiktok: readonly VerdictTiktokAccount[];
  /** GoHighLevel app installs: the client's own, and its share holder's. */
  installs: readonly VerdictInstall[];
  /** quickHealth's verdict; undefined when it could not be read. */
  health: HealthLevel | undefined;
}

export interface ClientVerdict {
  items: ConnectionItem[];
  /** Connected accounts (live or warning) per kind. */
  connected: Partial<Record<IntegrationKind, number>>;
  /** Quick health red, or at least one connection Broken. */
  broken: boolean;
  /** The CRM has sent events before, and none for over three days. */
  silent: boolean;
  needsAttention: boolean;
  /** Why it is broken, each once (`PROBLEM`). Empty unless `broken`. */
  problems: string[];
}

/**
 * The verdict on one client: its connection items, and whether it needs
 * attention. Pure — the loader below hands it the rows.
 */
export function clientVerdict(input: VerdictInput, now: Date): ClientVerdict {
  const c = input.client;
  const items: ConnectionItem[] = [];
  /** Why each Broken item is broken. */
  const brokenWhy = new Set<string>();
  /** What was never connected — a reason only when quick health is red. */
  const missingWhy = new Set<string>();

  const silent =
    Boolean(c.firstWebhookAt) &&
    (!c.lastWebhookAt || now.getTime() - c.lastWebhookAt.getTime() > SILENT_AFTER_MS);

  /* ── GoHighLevel ─────────────────────────────────────────────── */
  const own = input.installs.filter((i) => i.clientId === c.id);
  const ownInstall = own.find((i) => !i.uninstalledAt) ?? own[0];
  const sharedInstall = c.ghlShareInstallationId
    ? input.installs.find((i) => i.id === c.ghlShareInstallationId)
    : undefined;
  const isShareMember = Boolean(sharedInstall) && sharedInstall?.clientId !== c.id;
  const hasOwn = Boolean(c.ghlLocationId) && (c.ghlAuthMethod === "oauth" || Boolean(c.ghlTokenEncrypted));
  const crmName = c.ghlLocationName ?? ownInstall?.locationName ?? sharedInstall?.locationName ?? null;

  if (!hasOwn && !isShareMember) {
    items.push({ kind: "crm", name: "Not connected", ref: null, state: "missing", note: "No GoHighLevel sub-account linked" });
    missingWhy.add(PROBLEM.crmMissing);
  } else {
    const method = isShareMember
      ? "shared sub-account"
      : c.ghlAuthMethod === "oauth" ? "app install" : "private token";
    const base = { kind: "crm" as const, name: crmName ?? "GoHighLevel sub-account", ref: c.ghlLocationId ?? null };
    const uninstalled = isShareMember
      ? Boolean(sharedInstall?.uninstalledAt)
      : c.ghlAuthMethod === "oauth" && (!ownInstall || Boolean(ownInstall.uninstalledAt));
    if (uninstalled) {
      items.push({ ...base, state: "broken", note: `App was uninstalled (${method})` });
      brokenWhy.add(PROBLEM.crmUninstalled);
    } else if (!c.firstWebhookAt) {
      items.push({ ...base, state: "broken", note: `Connected by ${method}, but no event has ever arrived` });
      brokenWhy.add(PROBLEM.crmNeverHeard);
    } else if (silent) {
      items.push({ ...base, state: "warning", note: `Silent: last event ${ago(c.lastWebhookAt, now)}` });
    } else {
      items.push({ ...base, state: "live", note: `${method[0].toUpperCase()}${method.slice(1)} · last event ${ago(c.lastWebhookAt, now)}` });
    }
  }

  /* ── Ad platforms ────────────────────────────────────────────── */
  for (const a of input.meta) {
    const base = { kind: "meta" as const, name: a.accountName ?? `act_${a.adAccountId}`, ref: `act_${a.adAccountId}` };
    // A paused account is deliberately off: its sign-in lapsing changes nothing.
    const expiry = a.status === "paused" ? "none" : tokenExpiryState(a.tokenExpiresAt, now);
    if (expiry === "expired") {
      items.push({ ...base, state: "broken", note: "Facebook sign-in expired: reconnect to resume" });
      brokenWhy.add(PROBLEM.metaExpired);
    } else if (expiry === "expiring" && a.tokenExpiresAt) {
      items.push({
        ...base,
        state: "warning",
        note: `Facebook sign-in expires ${a.tokenExpiresAt.toISOString().slice(0, 10)}`,
      });
    } else {
      // Meta stamps the client row on every run; the account's own stamp is
      // newer data when present, the client's is the fallback.
      items.push({ ...base, ...adState(a.status, a.lastSyncedAt ?? c.lastSyncedAt, now) });
    }
  }
  for (const a of input.google) {
    items.push({
      kind: "google",
      name: a.accountName ?? a.customerId,
      ref: a.customerId,
      ...adState(a.status, a.lastSyncedAt, now),
    });
  }
  for (const a of input.tiktok) {
    const base = { kind: "tiktok" as const, name: a.advertiserName ?? a.advertiserId, ref: a.advertiserId };
    if (a.status !== "paused" && a.lastError) {
      items.push({ ...base, state: "broken", note: "Last sync failed: reconnect or re-test from the client's setup" });
      brokenWhy.add(PROBLEM.tiktokFailed);
    } else {
      items.push({ ...base, ...adState(a.status, a.lastSyncedAt, now) });
    }
  }
  const adItems = items.filter((i) => i.kind === "meta" || i.kind === "google" || i.kind === "tiktok");
  if (adItems.length === 0) {
    items.push({ kind: "meta", name: "No ad account connected", ref: null, state: "missing", note: "Connect Meta, Google or TikTok" });
    missingWhy.add(PROBLEM.adsMissing);
  }

  /* ── Alerts ──────────────────────────────────────────────────── */
  if (c.alertWebhookEncrypted) {
    items.push({
      kind: "alerts",
      name: alertChannel(c.alertWebhookEncrypted),
      ref: null,
      state: c.alertsEnabled ? "live" : "paused",
      note: c.alertsEnabled ? "Alerts are on" : "Webhook saved, alerts turned off",
    });
  }

  const connected: Partial<Record<IntegrationKind, number>> = {};
  for (const i of items) {
    if (i.state === "live" || i.state === "warning") connected[i.kind] = (connected[i.kind] ?? 0) + 1;
  }

  /* ── The verdict ─────────────────────────────────────────────── */
  const red = input.health === "red";
  const broken = red || items.some((i) => i.state === "broken");
  const problems = new Set(brokenWhy);
  if (red) {
    for (const why of missingWhy) problems.add(why);
    // Red with nothing above to show for it: quick health counts only ACTIVE
    // Meta and Google accounts, so a client whose every one is paused reads
    // red. Say so rather than leave the summary blank.
    if (problems.size === 0) {
      problems.add(
        adItems.length > 0 && adItems.every((i) => i.state === "paused") ? PROBLEM.adsPaused : PROBLEM.healthRed,
      );
    }
  }

  return { items, connected, broken, silent, needsAttention: broken || silent, problems: [...problems] };
}

/** What both platform pages read: the clients in scope, and a verdict on each active one. */
export interface ClientBook {
  /** Every client in scope, whatever its status, by name. */
  clients: Client[];
  /** One verdict per ACTIVE client in scope. */
  verdicts: Map<string, ClientVerdict>;
}

/**
 * Every client in scope, with a verdict on each active one.
 *
 * @param agencyIds  only these agencies (assigned-scope platform roles); null
 *                   for every agency. An empty list reads nothing at all.
 */
export async function loadClientVerdicts(now: Date, agencyIds: readonly string[] | null): Promise<ClientBook> {
  if (agencyIds && agencyIds.length === 0) return { clients: [], verdicts: new Map() };

  const inAgencies = agencyIds ? inArray(clients.agencyId, agencyIds) : undefined;
  /** In-scope client ids as a subquery, so every filter below runs in SQL. */
  const scopedIds = (activeOnly: boolean) =>
    db
      .select({ id: clients.id })
      .from(clients)
      .where(and(inAgencies, activeOnly ? eq(clients.status, "active") : undefined));

  const [clientRows, metaRows, googleRows, tiktokRows, installRows] = await Promise.all([
    db.select().from(clients).where(inAgencies).orderBy(asc(clients.name)),
    // Only the columns a verdict reads: no token leaves the database for this page.
    db
      .select({
        clientId: metaAdAccounts.clientId,
        adAccountId: metaAdAccounts.adAccountId,
        accountName: metaAdAccounts.accountName,
        status: metaAdAccounts.status,
        tokenExpiresAt: metaAdAccounts.tokenExpiresAt,
        lastSyncedAt: metaAdAccounts.lastSyncedAt,
      })
      .from(metaAdAccounts)
      .where(and(ne(metaAdAccounts.status, "removed"), inArray(metaAdAccounts.clientId, scopedIds(true)))),
    db
      .select({
        clientId: googleAdAccounts.clientId,
        customerId: googleAdAccounts.customerId,
        accountName: googleAdAccounts.accountName,
        status: googleAdAccounts.status,
        lastSyncedAt: googleAdAccounts.lastSyncedAt,
      })
      .from(googleAdAccounts)
      .where(and(ne(googleAdAccounts.status, "removed"), inArray(googleAdAccounts.clientId, scopedIds(true)))),
    db
      .select({
        clientId: tiktokAdAccounts.clientId,
        advertiserId: tiktokAdAccounts.advertiserId,
        advertiserName: tiktokAdAccounts.advertiserName,
        status: tiktokAdAccounts.status,
        lastSyncedAt: tiktokAdAccounts.lastSyncedAt,
        lastError: tiktokAdAccounts.lastError,
      })
      .from(tiktokAdAccounts)
      .where(and(ne(tiktokAdAccounts.status, "removed"), inArray(tiktokAdAccounts.clientId, scopedIds(true)))),
    /*
     * 🔴 Installs of in-scope clients only, of any status. That is each
     * client's own install and, for a member of a shared sub-account, the
     * holder's: a share never crosses agencies (`ghl/share-actions.ts` refuses
     * it), so the holder is in scope too, paused or not. An install that a
     * client points at but that belongs to a client outside the scope is never
     * read, so another agency's sub-account name cannot reach this page.
     */
    db
      .select({
        id: ghlInstallations.id,
        clientId: ghlInstallations.clientId,
        locationName: ghlInstallations.locationName,
        uninstalledAt: ghlInstallations.uninstalledAt,
      })
      .from(ghlInstallations)
      .where(inArray(ghlInstallations.clientId, scopedIds(false))),
  ]);

  const meta = byClient(metaRows);
  const google = byClient(googleRows);
  const tiktok = byClient(tiktokRows);
  const installsOf = byClient(installRows);
  const installById = new Map(installRows.map((i) => [i.id, i]));

  // Cheap, DB-only health — the same verdict as the client list's badge.
  const active = clientRows.filter((c) => c.status === "active");
  const health = new Map(
    await Promise.all(
      active.map(async (c) => [c.id, await quickHealth(c).catch((): HealthLevel => "unknown")] as const),
    ),
  );

  const verdicts = new Map<string, ClientVerdict>();
  for (const c of active) {
    const own = installsOf.get(c.id) ?? [];
    const shared = c.ghlShareInstallationId ? installById.get(c.ghlShareInstallationId) : undefined;
    verdicts.set(
      c.id,
      clientVerdict(
        {
          client: c,
          meta: meta.get(c.id) ?? [],
          google: google.get(c.id) ?? [],
          tiktok: tiktok.get(c.id) ?? [],
          installs: shared && !own.includes(shared) ? [...own, shared] : own,
          health: health.get(c.id),
        },
        now,
      ),
    );
  }
  return { clients: clientRows, verdicts };
}

/**
 * @param agencyIds  limit to these agencies (assigned-scope platform roles);
 *                   null for every agency. An empty list reads nothing.
 */
export async function loadIntegrationsOverview(
  now = new Date(),
  agencyIds: readonly string[] | null = null,
): Promise<IntegrationsOverview> {
  if (agencyIds && agencyIds.length === 0) {
    return {
      clients: [],
      totals: { connectionsLive: 0, byKind: {}, needsAttention: 0, agenciesNeedingAttention: 0, activeClients: 0, otherClients: 0 },
    };
  }

  const [agencyRows, book] = await Promise.all([
    db
      .select({ id: agencies.id, name: agencies.name })
      .from(agencies)
      .where(agencyIds ? inArray(agencies.id, agencyIds) : undefined),
    loadClientVerdicts(now, agencyIds),
  ]);
  const agencyName = new Map(agencyRows.map((a) => [a.id, a.name]));

  const rows: ClientIntegrations[] = [];
  for (const c of book.clients) {
    const v = book.verdicts.get(c.id);
    if (!v) continue; // paused or archived: counted below, never shown
    rows.push({
      id: c.id,
      name: c.name,
      slug: c.slug,
      agencyId: c.agencyId,
      agency: agencyName.get(c.agencyId) ?? "Unknown agency",
      needsAttention: v.needsAttention,
      items: v.items,
      connected: v.connected,
    });
  }

  // Trouble first, then by agency and client, so the page opens on the work.
  rows.sort(
    (a, b) =>
      Number(b.needsAttention) - Number(a.needsAttention) ||
      a.agency.localeCompare(b.agency) ||
      a.name.localeCompare(b.name),
  );

  const byKind: Partial<Record<IntegrationKind, number>> = {};
  for (const r of rows) {
    for (const [k, n] of Object.entries(r.connected) as [IntegrationKind, number][]) {
      byKind[k] = (byKind[k] ?? 0) + n;
    }
  }
  const flagged = rows.filter((r) => r.needsAttention);

  return {
    clients: rows,
    totals: {
      connectionsLive: Object.values(byKind).reduce((s, n) => s + (n ?? 0), 0),
      byKind,
      needsAttention: flagged.length,
      // By id: two agencies may share a name.
      agenciesNeedingAttention: new Set(flagged.map((r) => r.agencyId)).size,
      activeClients: rows.length,
      otherClients: book.clients.length - rows.length,
    },
  };
}

function byClient<T extends { clientId: string | null }>(rows: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    if (!r.clientId) continue;
    const list = out.get(r.clientId);
    if (list) list.push(r);
    else out.set(r.clientId, [r]);
  }
  return out;
}

function ago(at: Date | null, now: Date): string {
  if (!at) return "never";
  const h = (now.getTime() - at.getTime()) / 3_600_000;
  if (h < 1) return "under an hour ago";
  if (h < 48) return `${Math.floor(h)}h ago`;
  return `${Math.floor(h / 24)} days ago`;
}

/** Shared freshness rule for the three ad platforms. */
function adState(status: string, lastSyncedAt: Date | null, now: Date): Pick<ConnectionItem, "state" | "note"> {
  if (status === "paused") return { state: "paused", note: "Paused in the dashboard" };
  if (!lastSyncedAt) return { state: "warning", note: "Connected, never synced yet" };
  if (now.getTime() - lastSyncedAt.getTime() > STALE_AFTER_MS) {
    return { state: "warning", note: `Behind: last synced ${ago(lastSyncedAt, now)}` };
  }
  return { state: "live", note: `Synced ${ago(lastSyncedAt, now)}` };
}

/**
 * Which service an alert webhook posts to, from its host only.
 *
 * The URL itself is a secret (anyone holding it can post into the channel), so
 * it is decrypted only to read the host and never leaves this function.
 */
function alertChannel(encrypted: string): string {
  try {
    const host = new URL(decryptNullable(encrypted) ?? "").hostname;
    if (host.endsWith("slack.com")) return "Slack channel";
    if (host.endsWith("discord.com") || host.endsWith("discordapp.com")) return "Discord channel";
  } catch {
    // Undecryptable or not a URL: fall through to the generic name.
  }
  return "Alert webhook";
}
