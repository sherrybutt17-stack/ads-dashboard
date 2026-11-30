import { asc, inArray } from "drizzle-orm";
import { db } from "@/db";
import { agencies, users } from "@/db/schema";
import { loadClientVerdicts, type ClientVerdict } from "@/lib/platform-integrations";

/**
 * Platform admin: every agency on the platform, read-only.
 *
 * 🔴 Nothing here writes. Every figure is a SELECT against our own database, so
 * opening this page can never change a tenant's data.
 *
 * 🔴 No money, and no Stripe call (the owner's call, 28 Nov). The page used to
 * show revenue, a six-month chart and paying / trial / past-due status, and
 * all of it was guesswork: it priced every active client of every agency the
 * same, billed or not, and the chart drew months nobody had recorded. The real
 * billing runs on its own in `lib/billing.ts` and is read in Stripe, not here.
 *
 * Client health uses the Integrations page's verdict (`clientVerdict` in
 * `platform-integrations.ts`), so the two pages always count the same clients
 * as needing attention.
 */

/** One reason clients are broken, and how many of an agency's clients have it. */
export interface AgencyProblem {
  label: string;
  clients: number;
}

/** An agency's active clients, judged by the Integrations page's verdict. */
export interface AgencyClientCounts {
  activeClients: number;
  /** Active clients needing nothing. */
  healthyClients: number;
  /** Quick health red, or a connection Broken. */
  brokenClients: number;
  /**
   * CRM silent for over 3 days, and nothing broken. A client that is both is
   * counted once, as broken, so healthy + broken + silent = active.
   */
  silentCrm: number;
  /** Distinct clients that are broken or silent. */
  needingAttention: number;
  /** What is broken, most clients first. */
  problems: AgencyProblem[];
}

export interface AgencyRow extends AgencyClientCounts {
  id: string;
  name: string;
  suspended: boolean;
  /** Every client, paused and archived included. */
  totalClients: number;
  owner: string | null;
  joinedAt: string;
  lastActiveAt: string | null;
}

export interface AttentionItem {
  agencyId: string;
  agency: string;
  tone: "critical" | "warning";
  label: string;
  detail: string;
}

export interface PlatformOverview {
  agencies: AgencyRow[];
  attention: AttentionItem[];
  totals: {
    activeClients: number;
    clientsNeedingAttention: number;
    agenciesNeedingAttention: number;
  };
}

/** Pure: count one agency's active clients from their verdicts. */
export function countAgencyClients(verdicts: readonly ClientVerdict[]): AgencyClientCounts {
  const broken = verdicts.filter((v) => v.broken);
  const needingAttention = verdicts.filter((v) => v.needsAttention).length;

  const tally = new Map<string, number>();
  for (const v of broken) for (const p of v.problems) tally.set(p, (tally.get(p) ?? 0) + 1);
  // Stable sort: equal counts keep the order they were first seen in.
  const problems = [...tally]
    .map(([label, clients]) => ({ label, clients }))
    .sort((a, b) => b.clients - a.clients);

  return {
    activeClients: verdicts.length,
    healthyClients: verdicts.length - needingAttention,
    brokenClients: broken.length,
    silentCrm: verdicts.filter((v) => v.silent && !v.broken).length,
    needingAttention,
    problems,
  };
}

/**
 * Pure: the Needs attention list — what is broken in each agency, then whose
 * CRM has gone quiet.
 */
export function attentionItems(rows: readonly AgencyRow[]): AttentionItem[] {
  const out: AttentionItem[] = [];
  for (const r of rows) {
    if (r.brokenClients > 0) {
      const n = r.brokenClients;
      const what = n === 1 && r.problems.length === 1 ? "a broken connection" : "broken connections";
      const reasons = r.problems
        .map((p) => (n > 1 && p.clients > 1 ? `${p.label} (${p.clients})` : p.label))
        .join(", ");
      out.push({
        agencyId: r.id,
        agency: r.name,
        tone: "critical",
        label: `${n} ${plural(n, "client")} broken`,
        detail: `${n} ${plural(n, "client")} with ${what}: ${reasons}.`,
      });
    }
    if (r.silentCrm > 0) {
      out.push({
        agencyId: r.id,
        agency: r.name,
        tone: "warning",
        label: `${r.silentCrm} CRM ${plural(r.silentCrm, "connection")} silent`,
        detail: `${r.silentCrm} ${plural(r.silentCrm, "client account")} sent no CRM events for over 3 days.`,
      });
    }
  }
  return out;
}

/**
 * @param agencyIds  only these agencies; null for every agency. An empty list
 *                   reads nothing. (Every role that may open the page sees all
 *                   agencies today; the scope is honoured anyway, in SQL.)
 */
export async function loadPlatformOverview(
  now = new Date(),
  agencyIds: readonly string[] | null = null,
): Promise<PlatformOverview> {
  if (agencyIds && agencyIds.length === 0) {
    return { agencies: [], attention: [], totals: { activeClients: 0, clientsNeedingAttention: 0, agenciesNeedingAttention: 0 } };
  }

  const [agencyRows, userRows, book] = await Promise.all([
    db
      .select({ id: agencies.id, name: agencies.name, status: agencies.status, createdAt: agencies.createdAt })
      .from(agencies)
      .where(agencyIds ? inArray(agencies.id, agencyIds) : undefined)
      .orderBy(asc(agencies.createdAt)),
    db
      .select({
        agencyId: users.agencyId,
        name: users.name,
        email: users.email,
        role: users.role,
        status: users.status,
        lastLoginAt: users.lastLoginAt,
      })
      .from(users)
      .where(agencyIds ? inArray(users.agencyId, agencyIds) : undefined)
      .orderBy(asc(users.createdAt)),
    loadClientVerdicts(now, agencyIds),
  ]);

  const rows: AgencyRow[] = agencyRows.map((a) => {
    const mine = book.clients.filter((c) => c.agencyId === a.id);
    const verdicts = mine
      .map((c) => book.verdicts.get(c.id))
      .filter((v): v is ClientVerdict => Boolean(v));
    const people = userRows.filter((u) => u.agencyId === a.id && u.status === "active");
    // The owner is the agency's first operator login; a superadmin parked in
    // an agency is not its owner.
    const owner = people.find((u) => u.role === "agency") ?? null;
    const lastActive = people
      .map((u) => u.lastLoginAt?.getTime() ?? 0)
      .reduce((m, t) => Math.max(m, t), 0);
    return {
      id: a.id,
      name: a.name,
      suspended: a.status === "suspended",
      ...countAgencyClients(verdicts),
      totalClients: mine.length,
      owner: owner ? owner.name?.trim() || owner.email : null,
      joinedAt: a.createdAt.toISOString(),
      lastActiveAt: lastActive ? new Date(lastActive).toISOString() : null,
    };
  });
  rows.sort((x, y) => y.activeClients - x.activeClients || x.name.localeCompare(y.name));

  const flagged = rows.filter((r) => r.needingAttention > 0);
  return {
    agencies: rows,
    attention: attentionItems(rows),
    totals: {
      activeClients: rows.reduce((s, r) => s + r.activeClients, 0),
      clientsNeedingAttention: flagged.reduce((s, r) => s + r.needingAttention, 0),
      agenciesNeedingAttention: flagged.length,
    },
  };
}

function plural(n: number, word: string): string {
  return n === 1 ? word : `${word}s`;
}
