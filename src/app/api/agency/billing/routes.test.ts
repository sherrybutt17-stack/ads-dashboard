import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { createTestDb, type TestDb } from "@/lib/metrics/__testdb__/harness";
import { agencyBilling } from "@/db/schema";
import { createFakeStripe, type FakeStripe } from "@/lib/verispend/__fake__/fake-stripe";
import { __resetCatalogCacheForTests } from "@/lib/verispend/catalog";

/**
 * The three agency billing routes — trial, checkout, portal — end to end
 * against PGlite and the in-memory Stripe (`__fake__/fake-stripe.ts`).
 *
 * The guard comes first in every test that can show it: an agency without a
 * billing row (Reflexion, Growth Guild), a platform login, a client login and
 * a dashboard with Verispend switched off must all be answered before a single
 * request reaches Stripe.
 */

let harness: { db: TestDb; close: () => Promise<void> };
vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

const signedIn = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/auth", async () => {
  const roles = await import("@/lib/roles");
  return {
    getSessionUser: async () => signedIn.session,
    isAgencyOperator: (s: { role?: string } | null) => roles.isOperatorRole(s?.role),
    isSuperadmin: (s: { role?: string } | null) => roles.isPlatformRole(s?.role),
  };
});

const record = vi.fn(async (entry: unknown) => void entry);
vi.mock("@/lib/audit", () => ({
  record: (entry: unknown) => record(entry),
  requestContext: () => ({ ip: "203.0.113.9", userAgent: "vitest" }),
}));

const trial = await import("./trial/route");
const checkout = await import("./checkout/route");
const portal = await import("./portal/route");

const NEWCO = "aaaaaaaa-0000-4000-8000-000000000101"; // signed up after Verispend: has a row
const REFLEXION = "aaaaaaaa-0000-4000-8000-000000000102"; // existed before: no row
const OWNER = "bbbbbbbb-0000-4000-8000-000000000101";

let fake: FakeStripe;
let seeded: ReturnType<FakeStripe["seedCatalog"]>;

const asAgency = (agencyId: string, userId = OWNER) => ({ userId, agencyId, role: "agency", slugs: [] });

function post(handler: (req: NextRequest) => Promise<Response>, path: string, body?: unknown) {
  return handler(
    new NextRequest(`https://dash.example.test/api/agency/billing/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

async function rowOf(agencyId: string) {
  const [row] = await harness.db.select().from(agencyBilling).where(eq(agencyBilling.agencyId, agencyId));
  return row;
}

/** Fresh row (as sign-up writes it), fresh Stripe, fresh rate-limit window per agency id. */
let agencySeq = 0;
async function newAgency(): Promise<string> {
  agencySeq += 1;
  const id = `aaaaaaaa-0000-4000-8000-${String(200 + agencySeq).padStart(12, "0")}`;
  await harness.db.execute(sql`INSERT INTO agencies (id, name, slug) VALUES (${id}, ${`Agency ${agencySeq}`}, ${`agency-${agencySeq}`})`);
  await harness.db.insert(agencyBilling).values({ agencyId: id, ownerUserId: OWNER });
  return id;
}

beforeAll(async () => {
  harness = await createTestDb();
  await harness.db.execute(sql`INSERT INTO agencies (id, name, slug) VALUES (${NEWCO}, 'Newco', 'newco'), (${REFLEXION}, 'Reflexion', 'reflexion')`);
  await harness.db.execute(
    sql`INSERT INTO users (id, agency_id, email, password_hash, role) VALUES (${OWNER}, ${NEWCO}, 'owner@newco.test', 'x', 'agency')`,
  );
  await harness.db.insert(agencyBilling).values({ agencyId: NEWCO, ownerUserId: OWNER });
});

afterAll(async () => {
  await harness?.close();
});

beforeEach(() => {
  fake = createFakeStripe();
  seeded = fake.seedCatalog();
  vi.stubGlobal("fetch", fake.fetch);
  vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "sk_test_fake");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://dash.example.test");
  __resetCatalogCacheForTests();
  record.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("who may use the billing routes", () => {
  it("🔴 an agency with no billing row (Reflexion-shaped) gets a 404, and Stripe is never called", async () => {
    signedIn.session = asAgency(REFLEXION);
    for (const [handler, path, body] of [
      [trial.POST, "trial", { plan: "growth" }],
      [checkout.POST, "checkout", { plan: "growth" }],
      [portal.POST, "portal", {}],
    ] as const) {
      const res = await post(handler, path, body);
      expect(res.status, path).toBe(404);
      expect(await res.json()).toEqual({ error: "Billing isn't set up for this agency." });
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("a platform login (superadmin) is refused with a 403, before Stripe", async () => {
    signedIn.session = { userId: OWNER, agencyId: NEWCO, role: "superadmin", slugs: [], platformRole: null };
    const res = await post(trial.POST, "trial", { plan: "growth" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Billing is for agency logins." });

    // A platform role without home.manage is refused by ownAgencyDenied first.
    signedIn.session = { userId: OWNER, agencyId: NEWCO, role: "superadmin", slugs: [], platformRole: "support_agent" };
    expect((await post(checkout.POST, "checkout", { plan: "growth" })).status).toBe(403);
    expect(fake.requests).toHaveLength(0);
  });

  it("a client login and no session are refused with a 403", async () => {
    signedIn.session = { userId: OWNER, agencyId: NEWCO, role: "client", slugs: ["acme"] };
    expect((await post(portal.POST, "portal", {})).status).toBe(403);
    signedIn.session = null;
    expect((await post(trial.POST, "trial", { plan: "growth" })).status).toBe(403);
    expect(fake.requests).toHaveLength(0);
  });

  it("with Verispend switched off: 501, and Stripe is never called", async () => {
    vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "");
    signedIn.session = asAgency(NEWCO);
    const res = await post(trial.POST, "trial", { plan: "growth" });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "Billing isn't switched on yet." });
    expect(fake.requests).toHaveLength(0);
  });

  it("a bad body is a 400 (unknown plan, extra keys, no JSON)", async () => {
    signedIn.session = asAgency(await newAgency());
    expect((await post(trial.POST, "trial", { plan: "platinum" })).status).toBe(400);
    expect((await post(checkout.POST, "checkout", { plan: "growth", quantity: 9 })).status).toBe(400);
    expect((await post(trial.POST, "trial")).status).toBe(400);
    expect((await post(portal.POST, "portal", { flow: "cancel" })).status).toBe(400);
    expect(await (await post(trial.POST, "trial", { plan: "gold" })).json()).toEqual({ error: "Choose a plan." });
    expect(fake.requests).toHaveLength(0);
  });

  it("ten tries per agency per ten minutes, then 429 with Retry-After", async () => {
    signedIn.session = asAgency("aaaaaaaa-0000-4000-8000-0000000001ff"); // no row: every try is a cheap 404
    for (let i = 0; i < 10; i++) expect((await post(portal.POST, "portal", {})).status).toBe(404);
    const res = await post(trial.POST, "trial", { plan: "growth" });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("POST /api/agency/billing/trial", () => {
  it("starts the 14-day trial exactly as designed; a second one is a 409", async () => {
    const agency = await newAgency();
    signedIn.session = asAgency(agency);

    const res = await post(trial.POST, "trial", { plan: "growth" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, redirect: "/billing?started=trial" });

    const row = await rowOf(agency);
    expect(row).toMatchObject({ status: "trialing", plan: "growth", livemode: false, quantity: 0 });

    const create = fake.requests.find((r) => r.method === "POST" && r.path === "/subscriptions")!;
    const trialEnd = Number(create.form.trial_end);
    expect(Math.abs(trialEnd - (Math.floor(Date.now() / 1000) + 14 * 86_400))).toBeLessThan(120);
    expect(create.form).toEqual({
      customer: row.stripeCustomerId,
      "items[0][price]": seeded.priceIds.growth,
      "items[0][quantity]": "0",
      trial_end: String(trialEnd),
      "billing_cycle_anchor_config[day_of_month]": "1",
      "billing_cycle_anchor_config[hour]": "0",
      "billing_cycle_anchor_config[minute]": "0",
      "billing_cycle_anchor_config[second]": "0",
      proration_behavior: "none",
      "trial_settings[end_behavior][missing_payment_method]": "pause",
      "billing_mode[type]": "flexible",
      "metadata[verispend_agency_id]": agency,
      "metadata[verispend_plan]": "growth",
    });
    expect(create.idempotencyKey).toBe(`verispend-trial-${agency}-growth`);

    // The waived setup fee, once, on that subscription.
    const items = fake.list("invoiceitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ subscription: row.stripeSubscriptionId, discounts: ["verispend_setup_waived"] });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "billing.trial_started", agencyId: agency, ip: "203.0.113.9" }),
    );

    const again = await post(trial.POST, "trial", { plan: "growth" });
    expect(again.status).toBe(409);
    expect(fake.list("subscription")).toHaveLength(1);
  });

  it("answers 502 with a fixed message when Stripe fails, and the trial can be tried again", async () => {
    const agency = await newAgency();
    signedIn.session = asAgency(agency);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { type: "api_error", message: "sk_test_fake leaked?" } }), { status: 500 }));

    const res = await post(trial.POST, "trial", { plan: "starter" });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Stripe didn't answer. Nothing was set up — try again in a minute." });
    expect((await rowOf(agency)).trialStartedAt).toBeNull();

    vi.stubGlobal("fetch", fake.fetch);
    expect((await post(trial.POST, "trial", { plan: "starter" })).status).toBe(200);
  });
});

describe("POST /api/agency/billing/checkout", () => {
  it("answers Stripe's Checkout URL and stores the session for the plan page", async () => {
    const agency = await newAgency();
    signedIn.session = asAgency(agency);

    const res = await post(checkout.POST, "checkout", { plan: "scale" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; url: string };
    const [session] = fake.list("checkout.session");
    expect(body).toEqual({ ok: true, url: session.url });
    expect((await rowOf(agency)).lastCheckoutSessionId).toBe(session.id);

    const create = fake.requests.find((r) => r.method === "POST" && r.path === "/checkout/sessions")!;
    expect(create.form).toMatchObject({
      mode: "subscription",
      client_reference_id: agency,
      "metadata[verispend_agency_id]": agency,
      "line_items[0][price]": seeded.priceIds.scale,
      "line_items[0][quantity]": "1",
      "subscription_data[billing_cycle_anchor_config][day_of_month]": "1",
      "subscription_data[proration_behavior]": "none",
      success_url: "https://dash.example.test/billing?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://dash.example.test/billing/plan?canceled=1",
    });
    expect(Object.keys(create.form).some((k) => k.startsWith("payment_method_types"))).toBe(false);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ action: "billing.checkout_started" }));
  });

  it("is a 409 once the agency has a plan", async () => {
    const agency = await newAgency();
    signedIn.session = asAgency(agency);
    expect((await post(trial.POST, "trial", { plan: "growth" })).status).toBe(200);

    const res = await post(checkout.POST, "checkout", { plan: "growth" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "You already have a plan. Use Manage billing to change it." });
    expect(fake.list("checkout.session")).toHaveLength(0);
  });
});

describe("POST /api/agency/billing/portal", () => {
  it("is a 409 without a Stripe customer, and opens the agency's own customer with the Verispend configuration", async () => {
    const agency = await newAgency();
    signedIn.session = asAgency(agency);

    const none = await post(portal.POST, "portal", {});
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ error: "Choose a plan first." });
    expect(fake.requests).toHaveLength(0);

    expect((await post(trial.POST, "trial", { plan: "growth" })).status).toBe(200);
    const res = await post(portal.POST, "portal", { flow: "payment_method_update" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; url: string };
    expect(body.ok).toBe(true);
    expect(body.url).toMatch(/\/portal\/bps_/);

    const open = fake.requests.find((r) => r.path === "/billing_portal/sessions")!;
    expect(open.form).toMatchObject({
      customer: (await rowOf(agency)).stripeCustomerId,
      configuration: seeded.portalConfigurationId,
      return_url: "https://dash.example.test/billing",
      "flow_data[type]": "payment_method_update",
    });
  });

  it("opens the plain portal with no body at all", async () => {
    const agency = await newAgency();
    signedIn.session = asAgency(agency);
    expect((await post(trial.POST, "trial", { plan: "starter" })).status).toBe(200);
    const res = await post(portal.POST, "portal");
    expect(res.status).toBe(200);
    const open = fake.requests.find((r) => r.path === "/billing_portal/sessions")!;
    expect(open.form["flow_data[type]"]).toBeUndefined();
  });
});
