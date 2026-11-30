import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "@/lib/metrics/__testdb__/harness";
import type { VerdictInput } from "./platform-integrations";

/**
 * The platform Integrations page: one verdict per client, and a loader that
 * reads only what the viewer may see.
 *
 * 🔴 The review found the page saying "OK" beside connections it had itself
 * marked Broken — an expired Facebook sign-in, a failed TikTok sync, an
 * uninstalled GoHighLevel app — because "needs attention" read quick health
 * and CRM silence only, and quick health looks at none of those. The first
 * block pins the rule: red, OR any Broken connection, OR a CRM silent for over
 * three days. The Agencies page counts with the same function
 * (`platform-admin.test.ts`).
 *
 * 🔴 The second block is the scope. A member limited to assigned agencies used
 * to have EVERY agency's rows read and then filtered in JavaScript; the
 * database now returns nothing of another agency's, which is checked on the
 * rows the database actually returned, not only on what the page shows.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

/*
 * Quick health has its own tests (health.test.ts). Here it is an INPUT, set
 * per client, so each case says exactly what quick health thought and shows
 * what the verdict adds to it.
 */
const { quick, quickCalls } = vi.hoisted(() => ({
  quick: new Map<string, string>(),
  quickCalls: [] as string[],
}));
vi.mock("@/lib/health", () => ({
  quickHealth: async (c: { id: string }) => {
    quickCalls.push(c.id);
    return quick.get(c.id) ?? "green";
  },
}));

let mod: typeof import("./platform-integrations");

beforeAll(async () => {
  harness = await createTestDb();
  mod = await import("./platform-integrations");
});

afterAll(async () => {
  await harness.close();
});

const NOW = new Date("2026-11-28T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const before = (ms: number) => new Date(NOW.getTime() - ms);
const later = (ms: number) => new Date(NOW.getTime() + ms);

type MetaAccount = VerdictInput["meta"][number];
type TiktokAccount = VerdictInput["tiktok"][number];

const META: MetaAccount = {
  adAccountId: "111",
  accountName: "Parfaire ads",
  status: "active",
  tokenExpiresAt: null,
  lastSyncedAt: before(3 * HOUR),
};
const TIKTOK: TiktokAccount = {
  advertiserId: "222",
  advertiserName: "Parfaire TikTok",
  status: "active",
  lastSyncedAt: before(3 * HOUR),
  lastError: null,
};

/** A client whose every pipe is flowing: app installed, CRM heard from today, Meta synced. */
function healthy(over: Partial<VerdictInput> = {}, client: Partial<VerdictInput["client"]> = {}): VerdictInput {
  return {
    meta: [META],
    google: [],
    tiktok: [],
    installs: [{ id: "inst-1", clientId: "c-1", locationName: "Parfaire", uninstalledAt: null }],
    health: "green",
    ...over,
    client: {
      id: "c-1",
      ghlLocationId: "loc-1",
      ghlLocationName: "Parfaire",
      ghlAuthMethod: "oauth",
      ghlTokenEncrypted: null,
      ghlShareInstallationId: null,
      firstWebhookAt: before(30 * DAY),
      lastWebhookAt: before(2 * HOUR),
      lastSyncedAt: before(3 * HOUR),
      alertWebhookEncrypted: null,
      alertsEnabled: false,
      ...client,
    },
  };
}

const verdict = (input: VerdictInput) => mod.clientVerdict(input, NOW);
const states = (input: VerdictInput) => verdict(input).items.map((i) => `${i.kind}:${i.state}`);

describe("clientVerdict — one rule for both platform pages", () => {
  it("passes a client whose every pipe is flowing", () => {
    const v = verdict(healthy());
    expect(v).toMatchObject({ needsAttention: false, broken: false, silent: false, problems: [] });
    expect(states(healthy())).toEqual(["crm:live", "meta:live"]);
    expect(v.connected).toEqual({ crm: 1, meta: 1 });
  });

  it("🔴 flags an expired Facebook sign-in, though quick health is green", () => {
    const input = healthy({ meta: [{ ...META, tokenExpiresAt: before(DAY) }] });
    expect(states(input)).toContain("meta:broken");
    expect(verdict(input)).toMatchObject({ needsAttention: true, broken: true, problems: ["Facebook sign-in expired"] });
  });

  it("only warns about a sign-in that is about to expire", () => {
    const input = healthy({ meta: [{ ...META, tokenExpiresAt: later(5 * DAY) }] });
    expect(states(input)).toContain("meta:warning");
    expect(verdict(input).needsAttention).toBe(false);
  });

  it("🔴 flags a TikTok account whose last sync failed", () => {
    const input = healthy({ tiktok: [{ ...TIKTOK, lastError: "Access token is expired" }] });
    expect(states(input)).toContain("tiktok:broken");
    expect(verdict(input)).toMatchObject({ needsAttention: true, problems: ["TikTok sync failed"] });
  });

  it("🔴 flags a client whose own GoHighLevel app was uninstalled", () => {
    const input = healthy({
      installs: [{ id: "inst-1", clientId: "c-1", locationName: "Parfaire", uninstalledAt: before(2 * DAY) }],
    });
    expect(states(input)[0]).toBe("crm:broken");
    expect(verdict(input)).toMatchObject({ needsAttention: true, problems: ["GoHighLevel app uninstalled"] });
    // No install row at all reads the same way for an app connection.
    expect(verdict(healthy({ installs: [] })).problems).toEqual(["GoHighLevel app uninstalled"]);
  });

  it("does not flag or count a paused account, whatever state it was left in", () => {
    const input = healthy({
      meta: [
        META,
        { adAccountId: "333", accountName: "Old location", status: "paused", tokenExpiresAt: before(10 * DAY), lastSyncedAt: before(40 * DAY) },
      ],
      tiktok: [{ ...TIKTOK, status: "paused", lastError: "Access token is expired" }],
    });
    const v = verdict(input);
    expect(states(input)).toEqual(["crm:live", "meta:live", "meta:paused", "tiktok:paused"]);
    expect(v).toMatchObject({ needsAttention: false, broken: false, problems: [] });
    expect(v.connected).toEqual({ crm: 1, meta: 1 });
  });

  it("flags a CRM silent for over three days, without calling it broken", () => {
    const quiet = healthy({}, { lastWebhookAt: before(3 * DAY + HOUR) });
    expect(states(quiet)[0]).toBe("crm:warning");
    expect(verdict(quiet)).toMatchObject({ silent: true, broken: false, needsAttention: true, problems: [] });

    const recent = healthy({}, { lastWebhookAt: before(3 * DAY - HOUR) });
    expect(verdict(recent)).toMatchObject({ silent: false, needsAttention: false });
  });

  it("calls a CRM that never sent an event broken, not silent", () => {
    const input = healthy({}, { firstWebhookAt: null, lastWebhookAt: null });
    expect(verdict(input)).toMatchObject({
      silent: false,
      broken: true,
      needsAttention: true,
      problems: ["GoHighLevel never sent an event"],
    });
  });

  it("flags quick health red, and says what is missing", () => {
    const noCrm = healthy({ installs: [], health: "red" }, { ghlLocationId: null, ghlLocationName: null });
    expect(states(noCrm)[0]).toBe("crm:missing");
    expect(verdict(noCrm)).toMatchObject({ needsAttention: true, problems: ["GoHighLevel not connected"] });

    const noAds = healthy({ meta: [], health: "red" });
    expect(verdict(noAds).problems).toEqual(["No ad account connected"]);
  });

  it("explains a red client with nothing missing or broken", () => {
    // Quick health counts only active Meta and Google accounts.
    const allPaused = healthy({ meta: [{ ...META, status: "paused" }], health: "red" });
    expect(verdict(allPaused).problems).toEqual(["Every ad account paused"]);

    expect(verdict(healthy({ health: "red" })).problems).toEqual(["Health check failed"]);
  });

  it("names each reason once, however many accounts share it", () => {
    const input = healthy({
      meta: [
        { ...META, tokenExpiresAt: before(DAY) },
        { ...META, adAccountId: "444", tokenExpiresAt: before(2 * DAY) },
      ],
    });
    expect(verdict(input).problems).toEqual(["Facebook sign-in expired"]);
  });

  it("reads a shared sub-account through its holder's install", () => {
    const member = (uninstalledAt: Date | null) =>
      healthy(
        { installs: [{ id: "inst-h", clientId: "holder", locationName: "Shared practice", uninstalledAt }] },
        { ghlLocationId: null, ghlLocationName: null, ghlShareInstallationId: "inst-h" },
      );
    const live = verdict(member(null));
    expect(live.items[0]).toMatchObject({ kind: "crm", state: "live", name: "Shared practice" });
    expect(live.needsAttention).toBe(false);

    expect(verdict(member(before(DAY)))).toMatchObject({
      needsAttention: true,
      problems: ["GoHighLevel app uninstalled"],
    });
  });
});

/* ------------------------------------------------------------------ *
 * The loader, against a real Postgres
 * ------------------------------------------------------------------ */

const AG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const AG_B = "bbbbbbbb-0000-0000-0000-000000000002";
const A1 = "aaaaaaaa-1111-1111-1111-000000000001";
const A2 = "aaaaaaaa-1111-1111-1111-000000000002";
const A3 = "aaaaaaaa-1111-1111-1111-000000000003";
const A4 = "aaaaaaaa-1111-1111-1111-000000000004";
const B1 = "bbbbbbbb-1111-1111-1111-000000000001";
const INST_A1 = "aaaaaaaa-2222-2222-2222-000000000001";
const INST_A2 = "aaaaaaaa-2222-2222-2222-000000000002";
const INST_B1 = "bbbbbbbb-2222-2222-2222-000000000001";

/**
 * What only agency B's rows contain. None of it may come back for a member of
 * A. (INST_B1 is left out: Delta's own row carries it as a pointer.)
 */
const B_ONLY = [AG_B, B1, "Bravo agency", "Bravo Dental", "Bravo private location", "loc-b1", "tt-b1", "Bravo TikTok"];

async function seed() {
  const ts = (d: Date) => d.toISOString();
  await harness.db.execute(sql`
    INSERT INTO agencies (id, name, slug) VALUES
      (${AG_A}, 'Alpha agency', 'alpha'),
      (${AG_B}, 'Bravo agency', 'bravo')
  `);
  await harness.db.execute(sql`
    INSERT INTO clients (id, agency_id, name, slug, status, ghl_location_id, ghl_location_name,
                         ghl_auth_method, ghl_share_installation_id, first_webhook_at, last_webhook_at, last_synced_at)
    VALUES
      (${A1}, ${AG_A}, 'Alpha Clinic', 'alpha-clinic', 'active', 'loc-a1', 'Alpha Clinic', 'oauth', NULL,
       ${ts(before(30 * DAY))}, ${ts(before(HOUR))}, ${ts(before(2 * HOUR))}),
      (${A2}, ${AG_A}, 'Beta Clinic', 'beta-clinic', 'active', 'loc-a2', 'Beta Clinic', 'oauth', NULL,
       ${ts(before(30 * DAY))}, ${ts(before(HOUR))}, ${ts(before(2 * HOUR))}),
      (${A3}, ${AG_A}, 'Gamma Clinic', 'gamma-clinic', 'archived', NULL, NULL, 'pit', NULL, NULL, NULL, NULL),
      -- A client of A pointing at B's install. A share never crosses agencies,
      -- so this is bad data; it must not become a way to read B's sub-account.
      (${A4}, ${AG_A}, 'Delta Clinic', 'delta-clinic', 'active', NULL, NULL, 'oauth', ${INST_B1},
       ${ts(before(30 * DAY))}, ${ts(before(HOUR))}, NULL),
      (${B1}, ${AG_B}, 'Bravo Dental', 'bravo-dental', 'active', 'loc-b1', 'Bravo private location', 'oauth', NULL,
       ${ts(before(30 * DAY))}, ${ts(before(HOUR))}, ${ts(before(2 * HOUR))})
  `);
  await harness.db.execute(sql`
    INSERT INTO ghl_installations (id, location_id, access_token_encrypted, refresh_token_encrypted, expires_at,
                                   location_name, client_id)
    VALUES
      (${INST_A1}, 'loc-a1', 'x', 'x', ${ts(later(DAY))}, 'Alpha Clinic', ${A1}),
      (${INST_A2}, 'loc-a2', 'x', 'x', ${ts(later(DAY))}, 'Beta Clinic', ${A2}),
      (${INST_B1}, 'loc-b1', 'x', 'x', ${ts(later(DAY))}, 'Bravo private location', ${B1})
  `);
  await harness.db.execute(sql`
    INSERT INTO meta_ad_accounts (client_id, ad_account_id, account_name, status, token_expires_at, last_synced_at)
    VALUES
      (${A1}, '1001', 'Alpha ads', 'active', NULL, ${ts(before(2 * HOUR))}),
      (${A1}, '1009', 'Alpha old ads', 'removed', ${ts(before(DAY))}, NULL),
      (${A2}, '2001', 'Beta ads', 'active', ${ts(before(DAY))}, ${ts(before(2 * HOUR))}),
      (${A4}, '4001', 'Delta ads', 'active', NULL, ${ts(before(2 * HOUR))})
  `);
  await harness.db.execute(sql`
    INSERT INTO tiktok_ad_accounts (client_id, advertiser_id, advertiser_name, status, last_synced_at, last_error)
    VALUES (${B1}, 'tt-b1', 'Bravo TikTok', 'active', ${ts(before(2 * HOUR))}, 'Access token is expired')
  `);
}

type QueryClient = { query: (...args: unknown[]) => Promise<{ rows: unknown[] }> };

/** Runs `fn`, recording every query the database answered and the rows it returned. */
async function recordingQueries<T>(fn: () => Promise<T>): Promise<{ result: T; seen: { sql: string; rows: unknown[] }[] }> {
  const client = (harness.db as unknown as { $client: QueryClient }).$client;
  const original = client.query.bind(client);
  const seen: { sql: string; rows: unknown[] }[] = [];
  const spy = vi.spyOn(client, "query").mockImplementation(async (...args: unknown[]) => {
    const res = await original(...args);
    seen.push({ sql: String(args[0]), rows: res.rows });
    return res;
  });
  try {
    return { result: await fn(), seen };
  } finally {
    spy.mockRestore();
  }
}

describe("loadIntegrationsOverview — scoped in SQL", () => {
  beforeEach(async () => {
    await harness.db.execute(sql`
      TRUNCATE meta_ad_accounts, google_ad_accounts, tiktok_ad_accounts, ghl_installations, clients, agencies
      RESTART IDENTITY CASCADE
    `);
    quick.clear();
    quickCalls.length = 0;
    // Delta has no CRM of its own, so quick health is red for it.
    quick.set(A4, "red");
    await seed();
  });

  it("gives a member of one agency only that agency's active clients, trouble first", async () => {
    const data = await mod.loadIntegrationsOverview(NOW, [AG_A]);
    expect(data.clients.map((c) => c.name)).toEqual(["Beta Clinic", "Delta Clinic", "Alpha Clinic"]);
    expect(data.clients.map((c) => c.needsAttention)).toEqual([true, true, false]);
    expect(data.totals).toMatchObject({
      needsAttention: 2,
      agenciesNeedingAttention: 1,
      activeClients: 3,
      otherClients: 1,
    });
    // The removed account is not listed.
    expect(data.clients.find((c) => c.id === A1)?.items.map((i) => i.name)).toEqual(["Alpha Clinic", "Alpha ads"]);
  });

  it("🔴 reads nothing of another agency's from the database", async () => {
    const { result, seen } = await recordingQueries(() => mod.loadIntegrationsOverview(NOW, [AG_A]));
    expect(seen.length).toBeGreaterThan(0);
    const returned = JSON.stringify(seen.map((q) => q.rows));
    for (const marker of B_ONLY) expect(returned, `the database returned ${marker}`).not.toContain(marker);
    expect(JSON.stringify(result)).not.toContain("Bravo");
    expect(quickCalls).not.toContain(B1);
  });

  it("🔴 never follows a pointer to another agency's app install", async () => {
    const delta = (await mod.loadIntegrationsOverview(NOW, [AG_A])).clients.find((c) => c.id === A4);
    expect(delta?.items[0]).toMatchObject({ kind: "crm", state: "missing" });
  });

  it("reads nothing at all for an empty assignment", async () => {
    const { result, seen } = await recordingQueries(() => mod.loadIntegrationsOverview(NOW, []));
    expect(seen).toEqual([]);
    expect(result.clients).toEqual([]);
    expect(result.totals).toMatchObject({ needsAttention: 0, activeClients: 0, otherClients: 0 });
    expect(quickCalls).toEqual([]);
  });

  it("shows every agency to a role that sees them all", async () => {
    const data = await mod.loadIntegrationsOverview(NOW, null);
    const bravo = data.clients.find((c) => c.id === B1);
    expect(bravo).toMatchObject({ agency: "Bravo agency", agencyId: AG_B, needsAttention: true });
    expect(data.totals).toMatchObject({ needsAttention: 3, agenciesNeedingAttention: 2, activeClients: 4 });
  });

  it("judges active clients only, and never asks quick health about the rest", async () => {
    await mod.loadIntegrationsOverview(NOW, null);
    expect(quickCalls).not.toContain(A3);
    expect(new Set(quickCalls)).toEqual(new Set([A1, A2, A4, B1]));
  });
});
