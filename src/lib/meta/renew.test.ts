import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "@/lib/metrics/__testdb__/harness";

/**
 * "Renew all Facebook sign-ins": one sign-in replaces the expiring sign-in on
 * every ad account of an agency that the Facebook login can reach.
 *
 * It writes to every client of an agency at once, so what it must NOT touch
 * matters as much as what it renews — and none of that is visible to a
 * typechecker: another agency's accounts, a pasted never-expiring token, an
 * account on the shared token, a removed account, an archived client's account,
 * one the login can't reach, and one that already lasts longer.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

/** Which ad account ids the signing-in Facebook login can reach. */
let reachable: string[] = [];
let discoverError: Error | null = null;
const discoverCalls: string[] = [];
vi.mock("./connect", () => ({
  discoverMetaAccounts: async (token: string) => {
    discoverCalls.push(token);
    if (discoverError) throw discoverError;
    return reachable.map((id) => ({ adAccountId: id, name: null, currency: null, timezone: null, active: true }));
  },
}));

let mod: typeof import("./renew");
let crypto: typeof import("@/lib/crypto");

const AGENCY = "aaaaaaaa-0000-4000-8000-00000000000a";
const OTHER_AGENCY = "bbbbbbbb-0000-4000-8000-00000000000b";

const C_ALPHA = "11111111-1111-1111-1111-111111111111";
const C_BETA = "22222222-2222-2222-2222-222222222222";
const C_GONE = "33333333-3333-3333-3333-333333333333"; // archived
const C_RIVAL = "44444444-4444-4444-4444-444444444444"; // another agency

const DAY = 86_400_000;
const NOW = Date.now();
const soon = new Date(NOW + 3 * DAY);
const later = new Date(NOW + 20 * DAY);
const NEW_END = new Date(NOW + 60 * DAY);

const savedKey = process.env.ENCRYPTION_KEY;

async function run(q: string) {
  return (await harness.db.execute(sql.raw(q))) as unknown as { rows: Record<string, unknown>[] };
}

async function account(clientId: string, adAccountId: string, token: string | null, ends: Date | null, status = "active") {
  await run(
    `INSERT INTO meta_ad_accounts (client_id, ad_account_id, account_name, status, token_encrypted, token_expires_at)
     VALUES ('${clientId}', '${adAccountId}', 'Acct ${adAccountId}', '${status}',
             ${token ? `'${crypto.encrypt(token)}'` : "NULL"},
             ${ends ? `'${ends.toISOString()}'` : "NULL"})`,
  );
}

async function row(adAccountId: string) {
  const r = (
    await run(`SELECT token_encrypted, token_expires_at FROM meta_ad_accounts WHERE ad_account_id = '${adAccountId}'`)
  ).rows[0];
  return {
    token: r.token_encrypted ? crypto.decrypt(String(r.token_encrypted)) : null,
    ends: r.token_expires_at ? new Date(String(r.token_expires_at)).getTime() : null,
  };
}

beforeAll(async () => {
  harness = await createTestDb();
  process.env.ENCRYPTION_KEY = "a".repeat(64);
  crypto = await import("@/lib/crypto");
  mod = await import("./renew");
});

afterAll(async () => {
  await harness.close();
  if (savedKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = savedKey;
});

beforeEach(async () => {
  reachable = [];
  discoverError = null;
  discoverCalls.length = 0;
  await run(`TRUNCATE meta_ad_accounts, clients RESTART IDENTITY CASCADE`);
  for (const [id, name, agency, status] of [
    [C_ALPHA, "Alpha Clinic", AGENCY, "active"],
    [C_BETA, "Beta Dental", AGENCY, "paused"],
    [C_GONE, "Gone Spa", AGENCY, "archived"],
    [C_RIVAL, "Rival Eye", OTHER_AGENCY, "active"],
  ]) {
    await run(
      `INSERT INTO clients (id, name, slug, agency_id, status) VALUES ('${id}', '${name}', '${id.slice(0, 8)}', '${agency}', '${status}')`,
    );
  }
});

describe("planRenewal", () => {
  const s = (adAccountId: string, ends: Date) => ({ adAccountId, tokenExpiresAt: ends });

  it("renews what the login reaches, reports what it can't, and never shortens one", () => {
    const plan = mod.planRenewal(
      [s("1", soon), s("2", soon), s("3", new Date(NEW_END.getTime() + DAY)), s("4", NEW_END)],
      new Set(["1", "3", "4"]),
      NEW_END,
    );
    expect(plan.renew.map((x) => x.adAccountId)).toEqual(["1"]);
    expect(plan.unreachable.map((x) => x.adAccountId)).toEqual(["2"]);
    // Equal counts as "already as long": nothing to gain by rewriting it.
    expect(plan.alreadyLonger.map((x) => x.adAccountId)).toEqual(["3", "4"]);
  });

  it("a never-ending new sign-in replaces every reachable one", () => {
    const plan = mod.planRenewal([s("1", soon), s("2", new Date(NOW + 999 * DAY))], new Set(["1", "2"]), null);
    expect(plan.renew.map((x) => x.adAccountId)).toEqual(["1", "2"]);
  });
});

describe("renewAgencyMetaSignins", () => {
  it("🔴 renews the agency's reachable expiring sign-ins and nothing else", async () => {
    await account(C_ALPHA, "101", "old-alpha", soon); // renewed
    await account(C_BETA, "201", "old-beta", later); // renewed: paused client still counts
    await account(C_BETA, "202", "old-beta-2", soon, "paused"); // renewed: a paused account keeps its sign-in fresh
    await account(C_ALPHA, "102", "pasted-permanent", null); // never expires: left alone
    await account(C_ALPHA, "103", null, null); // rides the shared token: left alone
    await account(C_ALPHA, "104", null, null, "removed"); // removed, token already cleared: left alone
    await account(C_GONE, "301", "old-gone", soon); // archived client: left alone
    await account(C_RIVAL, "401", "old-rival", soon); // another agency: left alone
    await account(C_ALPHA, "105", "old-unreachable", soon); // the login can't see it

    reachable = ["101", "201", "202", "102", "103", "104", "301", "401"];
    const res = await mod.renewAgencyMetaSignins(AGENCY, "fresh-token", NEW_END);

    expect(res).toMatchObject({ total: 4, renewed: 3, alreadyLonger: 0 });
    expect(res.unreachable.map((u) => [u.adAccountId, u.clientName])).toEqual([["105", "Alpha Clinic"]]);

    for (const id of ["101", "201", "202"]) {
      expect(await row(id)).toEqual({ token: "fresh-token", ends: NEW_END.getTime() });
    }
    expect(await row("102")).toEqual({ token: "pasted-permanent", ends: null });
    expect(await row("103")).toEqual({ token: null, ends: null });
    expect(await row("104")).toEqual({ token: null, ends: null });
    expect(await row("301")).toEqual({ token: "old-gone", ends: soon.getTime() });
    expect(await row("401")).toEqual({ token: "old-rival", ends: soon.getTime() });
    expect(await row("105")).toEqual({ token: "old-unreachable", ends: soon.getTime() });
  });

  it("leaves a sign-in that already lasts longer exactly as it is", async () => {
    const further = new Date(NEW_END.getTime() + 5 * DAY);
    await account(C_ALPHA, "101", "newer-elsewhere", further);
    await account(C_ALPHA, "102", "old", soon);
    reachable = ["101", "102"];

    const res = await mod.renewAgencyMetaSignins(AGENCY, "fresh-token", NEW_END);
    expect(res).toMatchObject({ total: 2, renewed: 1, alreadyLonger: 1, unreachable: [] });
    expect(await row("101")).toEqual({ token: "newer-elsewhere", ends: further.getTime() });
    expect(await row("102")).toEqual({ token: "fresh-token", ends: NEW_END.getTime() });
  });

  it("a sign-in Facebook says never ends is stored as never ending", async () => {
    await account(C_ALPHA, "101", "old", soon);
    reachable = ["101"];
    const res = await mod.renewAgencyMetaSignins(AGENCY, "forever-token", null);
    expect(res.renewed).toBe(1);
    expect(await row("101")).toEqual({ token: "forever-token", ends: null });
  });

  it("doesn't ask Facebook at all when nothing in the agency expires", async () => {
    await account(C_ALPHA, "102", "pasted-permanent", null);
    await account(C_RIVAL, "401", "old-rival", soon);
    const res = await mod.renewAgencyMetaSignins(AGENCY, "fresh-token", NEW_END);
    expect(res).toEqual({ total: 0, renewed: 0, alreadyLonger: 0, unreachable: [] });
    expect(discoverCalls).toEqual([]);
  });

  it("a login that reaches none of them changes nothing and names them all", async () => {
    await account(C_ALPHA, "101", "old-a", soon);
    await account(C_BETA, "201", "old-b", later);
    reachable = ["999"];
    const res = await mod.renewAgencyMetaSignins(AGENCY, "fresh-token", NEW_END);
    expect(res.renewed).toBe(0);
    expect(res.unreachable.map((u) => u.adAccountId)).toEqual(["101", "201"]);
    expect(await row("101")).toEqual({ token: "old-a", ends: soon.getTime() });
  });

  it("writes nothing when Facebook can't list the login's ad accounts", async () => {
    await account(C_ALPHA, "101", "old", soon);
    discoverError = new Error("Facebook is down");
    await expect(mod.renewAgencyMetaSignins(AGENCY, "fresh-token", NEW_END)).rejects.toThrow("Facebook is down");
    expect(await row("101")).toEqual({ token: "old", ends: soon.getTime() });
  });

  it("lists the agency's expiring sign-ins soonest first, with the same exclusions", async () => {
    await account(C_BETA, "201", "b", later);
    await account(C_ALPHA, "101", "a", soon);
    await account(C_ALPHA, "102", "pasted-permanent", null);
    await account(C_GONE, "301", "g", soon);
    await account(C_RIVAL, "401", "r", soon);
    const list = await mod.listExpiringMetaSignins(AGENCY);
    expect(list.map((s) => [s.adAccountId, s.clientName, s.tokenExpiresAt.getTime()])).toEqual([
      ["101", "Alpha Clinic", soon.getTime()],
      ["201", "Beta Dental", later.getTime()],
    ]);
  });
});
