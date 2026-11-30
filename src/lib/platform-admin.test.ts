import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "@/lib/metrics/__testdb__/harness";
import type { ClientVerdict } from "./platform-integrations";
import type { AgencyRow } from "./platform-admin";

/**
 * The platform Agencies page: per-agency client counts and the Needs attention
 * list.
 *
 * 🔴 No money. The page priced every active client of every agency the same,
 * billed or not, and drew a six-month chart from data that was never
 * recorded. The owner had it removed (28 Nov); the real billing runs in
 * `lib/billing.ts`, untouched. These tests hold the page to counts.
 *
 * 🔴 One rule. A client needing attention here is one the Integrations page
 * flags, because both count with `clientVerdict`. The last block loads both
 * pages over the same data and compares them.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

// Quick health is an input here, as in platform-integrations.test.ts.
const { quick } = vi.hoisted(() => ({ quick: new Map<string, string>() }));
vi.mock("@/lib/health", () => ({
  quickHealth: async (c: { id: string }) => quick.get(c.id) ?? "green",
}));

let admin: typeof import("./platform-admin");
let integrations: typeof import("./platform-integrations");

beforeAll(async () => {
  harness = await createTestDb();
  admin = await import("./platform-admin");
  integrations = await import("./platform-integrations");
});

afterAll(async () => {
  await harness.close();
});

/* ------------------------------------------------------------------ *
 * Counting, pure
 * ------------------------------------------------------------------ */

const verdict = (over: Partial<ClientVerdict> = {}): ClientVerdict => ({
  items: [],
  connected: {},
  broken: false,
  silent: false,
  needsAttention: false,
  problems: [],
  ...over,
});
const ok = () => verdict();
const broken = (...problems: string[]) => verdict({ broken: true, needsAttention: true, problems });
const silent = () => verdict({ silent: true, needsAttention: true });
const brokenAndSilent = (...problems: string[]) =>
  verdict({ broken: true, silent: true, needsAttention: true, problems });

describe("countAgencyClients", () => {
  it("counts each client once, under its worse state", () => {
    const counts = admin.countAgencyClients([
      ok(),
      ok(),
      broken("Facebook sign-in expired"),
      brokenAndSilent("GoHighLevel app uninstalled"),
      silent(),
    ]);
    expect(counts).toEqual({
      activeClients: 5,
      healthyClients: 2,
      brokenClients: 2,
      silentCrm: 1,
      needingAttention: 3,
      problems: [
        { label: "Facebook sign-in expired", clients: 1 },
        { label: "GoHighLevel app uninstalled", clients: 1 },
      ],
    });
    // So the table's "healthy · broken · silent" always adds up to the clients.
    expect(counts.healthyClients + counts.brokenClients + counts.silentCrm).toBe(counts.activeClients);
  });

  it("tallies what is broken by how many clients have it, most first", () => {
    const { problems } = admin.countAgencyClients([
      broken("Facebook sign-in expired"),
      broken("TikTok sync failed", "Facebook sign-in expired"),
      broken("GoHighLevel app uninstalled"),
    ]);
    expect(problems).toEqual([
      { label: "Facebook sign-in expired", clients: 2 },
      { label: "TikTok sync failed", clients: 1 },
      { label: "GoHighLevel app uninstalled", clients: 1 },
    ]);
  });

  it("counts an agency with no active clients as zero", () => {
    expect(admin.countAgencyClients([])).toEqual({
      activeClients: 0,
      healthyClients: 0,
      brokenClients: 0,
      silentCrm: 0,
      needingAttention: 0,
      problems: [],
    });
  });
});

const row = (over: Partial<AgencyRow> = {}): AgencyRow => ({
  id: "ag-1",
  name: "Northside Agency",
  suspended: false,
  activeClients: 4,
  healthyClients: 4,
  brokenClients: 0,
  silentCrm: 0,
  needingAttention: 0,
  problems: [],
  totalClients: 4,
  owner: null,
  joinedAt: "2026-03-01T00:00:00.000Z",
  lastActiveAt: null,
  ...over,
});

describe("attentionItems", () => {
  it("🔴 says what is broken, not only how much", () => {
    const items = admin.attentionItems([
      row({
        brokenClients: 2,
        needingAttention: 2,
        healthyClients: 2,
        problems: [
          { label: "Facebook sign-in expired", clients: 1 },
          { label: "GoHighLevel app uninstalled", clients: 1 },
        ],
      }),
    ]);
    expect(items).toEqual([
      {
        agencyId: "ag-1",
        agency: "Northside Agency",
        tone: "critical",
        label: "2 clients broken",
        detail: "2 clients with broken connections: Facebook sign-in expired, GoHighLevel app uninstalled.",
      },
    ]);
  });

  it("words one client in the singular", () => {
    const one = (labels: string[]) =>
      admin.attentionItems([
        row({ brokenClients: 1, needingAttention: 1, problems: labels.map((label) => ({ label, clients: 1 })) }),
      ])[0];
    expect(one(["Facebook sign-in expired"])).toMatchObject({
      label: "1 client broken",
      detail: "1 client with a broken connection: Facebook sign-in expired.",
    });
    expect(one(["Facebook sign-in expired", "TikTok sync failed"]).detail).toBe(
      "1 client with broken connections: Facebook sign-in expired, TikTok sync failed.",
    );
  });

  it("counts a reason that several clients share", () => {
    const [item] = admin.attentionItems([
      row({
        brokenClients: 3,
        needingAttention: 3,
        problems: [
          { label: "Facebook sign-in expired", clients: 2 },
          { label: "GoHighLevel app uninstalled", clients: 1 },
        ],
      }),
    ]);
    expect(item.detail).toBe(
      "3 clients with broken connections: Facebook sign-in expired (2), GoHighLevel app uninstalled.",
    );
  });

  it("then lists whose CRM went quiet", () => {
    expect(admin.attentionItems([row({ silentCrm: 2, needingAttention: 2 })])).toEqual([
      {
        agencyId: "ag-1",
        agency: "Northside Agency",
        tone: "warning",
        label: "2 CRM connections silent",
        detail: "2 client accounts sent no CRM events for over 3 days.",
      },
    ]);
    expect(admin.attentionItems([row({ silentCrm: 1, needingAttention: 1 })])[0].detail).toBe(
      "1 client account sent no CRM events for over 3 days.",
    );
  });

  it("lists nothing for an agency with nothing wrong", () => {
    expect(admin.attentionItems([row()])).toEqual([]);
  });
});

/* ------------------------------------------------------------------ *
 * The loader, against a real Postgres
 * ------------------------------------------------------------------ */

const NOW = new Date("2026-11-28T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ts = (msBefore: number) => new Date(NOW.getTime() - msBefore).toISOString();

const AG_N = "aaaaaaaa-0000-0000-0000-00000000000a";
const AG_S = "bbbbbbbb-0000-0000-0000-00000000000b";
const N1 = "aaaaaaaa-1111-1111-1111-00000000000a";
const N2 = "aaaaaaaa-1111-1111-1111-00000000000b";
const N3 = "aaaaaaaa-1111-1111-1111-00000000000c";
const N4 = "aaaaaaaa-1111-1111-1111-00000000000d";
const N5 = "aaaaaaaa-1111-1111-1111-00000000000e";
const S1 = "bbbbbbbb-1111-1111-1111-00000000000a";
const S2 = "bbbbbbbb-1111-1111-1111-00000000000b";

async function seed() {
  await harness.db.execute(sql`
    INSERT INTO agencies (id, name, slug, status, created_at) VALUES
      (${AG_N}, 'Northside Agency', 'northside', 'active', '2026-03-01T00:00:00Z'),
      (${AG_S}, 'Southside Agency', 'southside', 'suspended', '2025-06-01T00:00:00Z')
  `);
  await harness.db.execute(sql`
    INSERT INTO users (agency_id, email, password_hash, role, name, status, created_at, last_login_at) VALUES
      (${AG_N}, 'platform@example.com', 'x', 'superadmin', 'Platform Person', 'active', '2026-01-01T00:00:00Z', ${ts(HOUR)}),
      (${AG_N}, 'sam@example.com', 'x', 'agency', 'Sam Owner', 'active', '2026-03-01T00:00:00Z', ${ts(5 * DAY)}),
      (${AG_N}, 'riley@example.com', 'x', 'agency', 'Riley', 'active', '2026-04-01T00:00:00Z', ${ts(2 * DAY)}),
      (${AG_S}, 'bo@example.com', 'x', 'agency', NULL, 'active', '2025-06-01T00:00:00Z', ${ts(40 * DAY)}),
      (${AG_S}, 'gone@example.com', 'x', 'agency', 'Gone', 'disabled', '2025-05-01T00:00:00Z', ${ts(HOUR)})
  `);
  // Northside: one healthy, one expired Facebook sign-in, one uninstalled
  // app, one silent CRM, one archived. Southside: a failed TikTok sync and a
  // paused client.
  await harness.db.execute(sql`
    INSERT INTO clients (id, agency_id, name, slug, status, ghl_location_id, ghl_auth_method,
                         first_webhook_at, last_webhook_at, last_synced_at)
    VALUES
      (${N1}, ${AG_N}, 'Alpha', 'alpha', 'active', 'loc-n1', 'oauth', ${ts(30 * DAY)}, ${ts(HOUR)}, ${ts(2 * HOUR)}),
      (${N2}, ${AG_N}, 'Beta', 'beta', 'active', 'loc-n2', 'oauth', ${ts(30 * DAY)}, ${ts(HOUR)}, ${ts(2 * HOUR)}),
      (${N3}, ${AG_N}, 'Gamma', 'gamma', 'active', 'loc-n3', 'oauth', ${ts(30 * DAY)}, ${ts(4 * DAY)}, ${ts(2 * HOUR)}),
      (${N4}, ${AG_N}, 'Delta', 'delta', 'active', 'loc-n4', 'oauth', ${ts(30 * DAY)}, ${ts(5 * DAY)}, ${ts(2 * HOUR)}),
      (${N5}, ${AG_N}, 'Epsilon', 'epsilon', 'archived', NULL, 'pit', NULL, NULL, NULL),
      (${S1}, ${AG_S}, 'Sigma', 'sigma', 'active', 'loc-s1', 'oauth', ${ts(30 * DAY)}, ${ts(HOUR)}, NULL),
      (${S2}, ${AG_S}, 'Tau', 'tau', 'paused', NULL, 'pit', NULL, NULL, NULL)
  `);
  await harness.db.execute(sql`
    INSERT INTO ghl_installations (location_id, access_token_encrypted, refresh_token_encrypted, expires_at,
                                   location_name, client_id, uninstalled_at)
    VALUES
      ('loc-n1', 'x', 'x', ${ts(-DAY)}, 'Alpha', ${N1}, NULL),
      ('loc-n2', 'x', 'x', ${ts(-DAY)}, 'Beta', ${N2}, NULL),
      ('loc-n3', 'x', 'x', ${ts(-DAY)}, 'Gamma', ${N3}, ${ts(4 * DAY)}),
      ('loc-n4', 'x', 'x', ${ts(-DAY)}, 'Delta', ${N4}, NULL),
      ('loc-s1', 'x', 'x', ${ts(-DAY)}, 'Sigma', ${S1}, NULL)
  `);
  await harness.db.execute(sql`
    INSERT INTO meta_ad_accounts (client_id, ad_account_id, status, token_expires_at, last_synced_at) VALUES
      (${N1}, '101', 'active', NULL, ${ts(2 * HOUR)}),
      (${N2}, '102', 'active', ${ts(DAY)}, ${ts(2 * HOUR)}),
      (${N3}, '103', 'active', NULL, ${ts(2 * HOUR)}),
      (${N4}, '104', 'active', NULL, ${ts(2 * HOUR)})
  `);
  await harness.db.execute(sql`
    INSERT INTO tiktok_ad_accounts (client_id, advertiser_id, status, last_synced_at, last_error)
    VALUES (${S1}, 'tt-s1', 'active', ${ts(2 * HOUR)}, 'Access token is expired')
  `);
}

describe("loadPlatformOverview", () => {
  beforeEach(async () => {
    await harness.db.execute(sql`
      TRUNCATE meta_ad_accounts, google_ad_accounts, tiktok_ad_accounts, ghl_installations, clients, users, agencies
      RESTART IDENTITY CASCADE
    `);
    quick.clear();
    await seed();
  });

  it("counts each agency's clients and names its owner", async () => {
    const data = await admin.loadPlatformOverview(NOW);
    const north = data.agencies.find((a) => a.id === AG_N)!;
    expect(north).toMatchObject({
      name: "Northside Agency",
      suspended: false,
      activeClients: 4,
      totalClients: 5,
      healthyClients: 1,
      brokenClients: 2,
      silentCrm: 1,
      needingAttention: 3,
      // The first operator login, not the platform login parked in the agency.
      owner: "Sam Owner",
      joinedAt: "2026-03-01T00:00:00.000Z",
      lastActiveAt: ts(HOUR),
    });

    const south = data.agencies.find((a) => a.id === AG_S)!;
    expect(south).toMatchObject({
      suspended: true,
      activeClients: 1,
      totalClients: 2,
      brokenClients: 1,
      // No name on file: the email stands in. A disabled login is not activity.
      owner: "bo@example.com",
      lastActiveAt: ts(40 * DAY),
    });

    expect(data.agencies.map((a) => a.name)).toEqual(["Northside Agency", "Southside Agency"]);
    expect(data.totals).toEqual({ activeClients: 5, clientsNeedingAttention: 4, agenciesNeedingAttention: 2 });
  });

  it("🔴 says what is broken in each agency", async () => {
    const { attention } = await admin.loadPlatformOverview(NOW);
    expect(attention.map((a) => [a.agency, a.tone, a.detail])).toEqual([
      [
        "Northside Agency",
        "critical",
        "2 clients with broken connections: Facebook sign-in expired, GoHighLevel app uninstalled.",
      ],
      ["Northside Agency", "warning", "1 client account sent no CRM events for over 3 days."],
      ["Southside Agency", "critical", "1 client with a broken connection: TikTok sync failed."],
    ]);
  });

  it("🔴 flags exactly the clients the Integrations page flags", async () => {
    const [overview, page] = await Promise.all([
      admin.loadPlatformOverview(NOW),
      integrations.loadIntegrationsOverview(NOW),
    ]);
    expect(overview.totals.clientsNeedingAttention).toBe(page.totals.needsAttention);
    expect(overview.totals.agenciesNeedingAttention).toBe(page.totals.agenciesNeedingAttention);
    for (const a of overview.agencies) {
      const flagged = page.clients.filter((c) => c.agencyId === a.id && c.needsAttention).length;
      expect(a.needingAttention, a.name).toBe(flagged);
    }
  });

  it("🔴 carries no money, and never calls Stripe even with a key set", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_not_a_real_key");
    const fetchSpy = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const data = await admin.loadPlatformOverview(NOW);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(Object.keys(data).sort()).toEqual(["agencies", "attention", "totals"]);
      for (const key of ["billing", "monthlyUsd", "billableClients", "mrr"]) {
        expect(data.agencies[0]).not.toHaveProperty(key);
      }
      expect(JSON.stringify(data)).not.toMatch(/\$|payment|trial|past due/i);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("🔴 imports nothing from billing or Stripe", () => {
    // The real per-client bill lives in lib/billing.ts; this page has no
    // business reading it, so a later "just show the revenue" fails here.
    const src = readFileSync(join(__dirname, "platform-admin.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']@\/lib\/(billing|stripe)/);
  });

  it("keeps to the agencies given, and reads nothing for none", async () => {
    const north = await admin.loadPlatformOverview(NOW, [AG_N]);
    expect(north.agencies.map((a) => a.id)).toEqual([AG_N]);
    expect(north.totals.activeClients).toBe(4);
    expect(JSON.stringify(north)).not.toContain("Southside");

    const none = await admin.loadPlatformOverview(NOW, []);
    expect(none).toEqual({
      agencies: [],
      attention: [],
      totals: { activeClients: 0, clientsNeedingAttention: 0, agenciesNeedingAttention: 0 },
    });
  });
});
