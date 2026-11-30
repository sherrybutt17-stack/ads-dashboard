import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { createTestDb, type TestDb } from "@/lib/metrics/__testdb__/harness";
import { agencyBilling } from "@/db/schema";
import { stripeRequestWith } from "@/lib/stripe/client";
import { createFakeStripe, type FakeStripe } from "@/lib/verispend/__fake__/fake-stripe";
import { __resetCatalogCacheForTests } from "@/lib/verispend/catalog";

/**
 * Verispend's daily quantity sync, against PGlite and the in-memory Stripe.
 *
 * What it must do: set each signed-up agency's quantity to its non-archived
 * client accounts, with no proration. What it must never do: list
 * subscriptions, touch one it did not store (Reflexion's), or turn the public
 * reconcile run red over a sandbox hiccup.
 */

let harness: { db: TestDb; close: () => Promise<void> };
vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

vi.mock("@/lib/audit", () => ({
  record: async () => {},
  requestContext: () => ({ ip: null, userAgent: null }),
}));

const { GET } = await import("./route");
const start = await import("@/lib/verispend/start");
const sync = await import("@/lib/verispend/sync");

const OWNER = "bbbbbbbb-0000-4000-8000-000000000401";
let fake: FakeStripe;

const call = (bearer?: string) =>
  GET(
    new NextRequest("https://dash.example.test/api/cron/verispend", {
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    }),
  );

async function rowOf(agencyId: string) {
  const [row] = await harness.db.select().from(agencyBilling).where(eq(agencyBilling.agencyId, agencyId));
  return row;
}

let agencySeq = 0;
async function newAgency(): Promise<string> {
  agencySeq += 1;
  const id = `aaaaaaaa-0000-4000-8000-${String(400 + agencySeq).padStart(12, "0")}`;
  await harness.db.execute(sql`INSERT INTO agencies (id, name, slug) VALUES (${id}, ${`Cron ${agencySeq}`}, ${`cron-${agencySeq}`})`);
  await harness.db.insert(agencyBilling).values({ agencyId: id, ownerUserId: OWNER });
  return id;
}

async function addClients(agencyId: string, statuses: string[]) {
  for (const [i, status] of statuses.entries()) {
    await harness.db.execute(
      sql`INSERT INTO clients (name, slug, agency_id, status) VALUES (${`C${i}`}, ${`${agencyId.slice(-3)}-${i}-${status}`}, ${agencyId}, ${status})`,
    );
  }
}

/** An agency on a paid plan: Checkout opened, paid on the fake, and applied. */
async function payingAgency(): Promise<{ agency: string; subscription: string }> {
  const agency = await newAgency();
  const { url } = await start.startCheckout({ agencyId: agency, userId: OWNER, plan: "growth" });
  const sessionId = url.split("/").pop()!;
  const { subscription } = fake.completeCheckout(sessionId);
  expect(await sync.applyCheckoutSession(agency, sessionId)).toBe("applied");
  return { agency, subscription: subscription.id };
}

beforeAll(async () => {
  harness = await createTestDb();
  await harness.db.execute(sql`INSERT INTO agencies (id, name, slug) VALUES ('aaaaaaaa-0000-4000-8000-000000000400', 'Home', 'cron-home')`);
  await harness.db.execute(
    sql`INSERT INTO users (id, agency_id, email, password_hash, role) VALUES (${OWNER}, 'aaaaaaaa-0000-4000-8000-000000000400', 'owner@cron.test', 'x', 'agency')`,
  );
});

afterAll(async () => {
  await harness?.close();
});

beforeEach(async () => {
  fake = createFakeStripe();
  fake.seedCatalog();
  vi.stubGlobal("fetch", fake.fetch);
  vi.stubEnv("CRON_SECRET", "s3cret");
  vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "sk_test_fake");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://dash.example.test");
  __resetCatalogCacheForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  // Each test starts with no Verispend agencies: the cron takes every row it finds.
  await harness.db.execute(sql`DELETE FROM agency_billing`);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GET /api/cron/verispend", () => {
  it("requires the cron secret", async () => {
    expect((await call()).status).toBe(401);
    expect((await call("wrong")).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "");
    expect((await call("")).status).toBe(401);
    expect(fake.requests).toHaveLength(0);
  });

  it("does nothing, and says so in a fixed note, until Verispend is switched on", async () => {
    vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "");
    const res = await call("s3cret");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skipped: "verispend not configured", deferred: 0, results: [] });
    expect(fake.requests).toHaveLength(0);
  });

  it("🔴 sets the quantity to the non-archived client accounts, without proration, and never lists subscriptions", async () => {
    const { agency, subscription } = await payingAgency();
    await addClients(agency, ["active", "paused", "active", "archived"]);
    fake.requests.length = 0;

    const res = await call("s3cret");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, deferred: 0, results: [{ status: "updated" }] });
    const set = fake.requests.filter((r) => r.method === "POST" && r.path.startsWith("/subscription_items/"));
    expect(set).toHaveLength(1);
    expect(set[0].form).toEqual({ quantity: "3", proration_behavior: "none" });
    expect(set[0].idempotencyKey).toBeNull();
    expect(fake.object(subscription)!.items.data[0].quantity).toBe(3);
    expect((await rowOf(agency)).quantity).toBe(3);
    expect(fake.requests.some((r) => r.method === "GET" && r.path === "/subscriptions")).toBe(false);

    // A second run finds nothing to change.
    fake.requests.length = 0;
    expect(await (await call("s3cret")).json()).toEqual({ ok: true, deferred: 0, results: [{ status: "unchanged" }] });
    expect(fake.writes()).toEqual([]);
  });

  it("🔴 never touches a subscription it did not store — Reflexion's, in the same Stripe account", async () => {
    const cfg = { key: "sk_test_fake" };
    const reflexion = await stripeRequestWith<{ id: string }>(cfg, "POST", "/customers", { name: "Reflexion" });
    const reflexionSub = await stripeRequestWith<{ id: string }>(cfg, "POST", "/subscriptions", {
      customer: reflexion.id,
      items: [{ price: (await stripeRequestWith<{ data: Array<{ id: string }> }>(cfg, "GET", "/prices", { lookup_keys: ["verispend_starter_monthly"] })).data[0].id, quantity: 42 }],
      metadata: { gg_agency_id: "aaaaaaaa-0000-4000-8000-0000000004aa" },
    });
    await payingAgency();
    fake.requests.length = 0;

    expect((await call("s3cret")).status).toBe(200);

    expect(fake.requests.some((r) => r.path.includes(reflexionSub.id) || r.path.includes(reflexion.id))).toBe(false);
    expect(fake.object(reflexionSub.id)!.items.data[0].quantity).toBe(42);
  });

  it("answers only a status per agency — the reconcile log is public", async () => {
    await payingAgency();
    const body = (await (await call("s3cret")).json()) as { results: Array<Record<string, unknown>> };
    for (const r of body.results) expect(Object.keys(r)).toEqual(["status"]);
  });

  it("a test-mode failure is logged and still answers 200, so a sandbox hiccup never turns the run red", async () => {
    await payingAgency();
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });

    const res = await call("s3cret");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, deferred: 0, results: [{ status: "failed" }] });
    expect(console.error).toHaveBeenCalled();
  });

  it("a live-mode failure is a 502: a wrong count is a wrong bill", async () => {
    const agency = await newAgency();
    await harness.db
      .update(agencyBilling)
      .set({ status: "active", livemode: true, stripeCustomerId: "cus_live", stripeSubscriptionId: "sub_live", plan: "growth" })
      .where(eq(agencyBilling.agencyId, agency));
    // A live key: the fake answers 401 to anything but a test key, like a refused call would.
    vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "rk_live_verispend");

    const res = await call("s3cret");

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, deferred: 0, results: [{ status: "failed" }] });
  });
});
