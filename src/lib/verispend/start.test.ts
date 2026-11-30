import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "../metrics/__testdb__/harness";
import { agencyBilling } from "@/db/schema";
import { StripeApiError } from "@/lib/stripe/client";
import type { VerispendCatalog } from "./catalog";

/**
 * What the three agency billing routes do: start a trial, open Checkout, open
 * the portal. The store is real (PGlite); the Stripe calls are faked at
 * `billing-ops`, so each test says which Stripe calls happen — and, for every
 * refusal, that none does.
 */

let harness: { db: TestDb; close: () => Promise<void> };
vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

const record = vi.fn(async (entry: unknown) => void entry);
vi.mock("@/lib/audit", () => ({
  record: (entry: unknown) => record(entry),
  requestContext: () => ({ ip: null, userAgent: null }),
}));

const ops = vi.hoisted(() => ({
  createCustomer: vi.fn(),
  createTrialSubscription: vi.fn(),
  createBuyNowCheckout: vi.fn(),
  createPortalSession: vi.fn(),
  addWaivedSetupFee: vi.fn(),
}));
vi.mock("./billing-ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./billing-ops")>()),
  createCustomer: (...a: unknown[]) => ops.createCustomer(...a),
  createTrialSubscription: (...a: unknown[]) => ops.createTrialSubscription(...a),
  createBuyNowCheckout: (...a: unknown[]) => ops.createBuyNowCheckout(...a),
  createPortalSession: (...a: unknown[]) => ops.createPortalSession(...a),
  addWaivedSetupFee: (...a: unknown[]) => ops.addWaivedSetupFee(...a),
}));

const loadCatalog = vi.hoisted(() => vi.fn());
vi.mock("./catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./catalog")>()),
  loadCatalog: (...a: unknown[]) => loadCatalog(...a),
}));

let start: typeof import("./start");

const NEWCO = "aaaaaaaa-0000-4000-8000-0000000000e1";
const OWNER = "bbbbbbbb-0000-4000-8000-0000000000e1";
const TEAMMATE = "bbbbbbbb-0000-4000-8000-0000000000e2";

const CATALOG = {
  mode: "test",
  plans: {
    starter: { id: "starter", name: "Starter", priceId: "price_starter", unitAmount: 700, aiRunsIncluded: 10, maxRunsPerAccount: 30 },
    growth: { id: "growth", name: "Growth", priceId: "price_growth", unitAmount: 1200, aiRunsIncluded: 40, maxRunsPerAccount: 120 },
    scale: { id: "scale", name: "Scale", priceId: "price_scale", unitAmount: 1800, aiRunsIncluded: 100, maxRunsPerAccount: 300 },
  },
  setupFee: { priceId: "price_setup", productId: "verispend_setup_fee", amount: 150000, couponId: "verispend_setup_waived" },
  portalConfigurationId: "bpc_verispend",
  loadedAt: 0,
} as unknown as VerispendCatalog;

const TRIAL_END = Math.floor(Date.UTC(2026, 11, 14) / 1000);

function trialSub(agencyId = NEWCO) {
  return {
    id: "sub_trial",
    status: "trialing",
    livemode: false,
    created: TRIAL_END - 14 * 86_400,
    customer: "cus_new",
    metadata: { verispend_agency_id: agencyId, verispend_plan: "growth" },
    trial_end: TRIAL_END,
    cancel_at: null,
    canceled_at: null,
    default_payment_method: null,
    items: {
      data: [
        {
          id: "si_trial",
          quantity: 0,
          current_period_start: TRIAL_END - 14 * 86_400,
          current_period_end: TRIAL_END,
          price: {
            id: "price_growth",
            lookup_key: "verispend_growth_monthly",
            unit_amount: 1200,
            currency: "usd",
            active: true,
            billing_scheme: "per_unit",
            type: "recurring",
            recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
            product: "verispend_plan_growth",
            metadata: {},
          },
        },
      ],
    },
  };
}

async function rowOf(agencyId: string) {
  const [row] = await harness.db.select().from(agencyBilling).where(eq(agencyBilling.agencyId, agencyId));
  return row;
}

async function seed(fields: Partial<typeof agencyBilling.$inferInsert> = {}) {
  await harness.db.delete(agencyBilling).where(eq(agencyBilling.agencyId, NEWCO));
  await harness.db.insert(agencyBilling).values({ agencyId: NEWCO, ownerUserId: OWNER, ...fields });
}

const stripeCalls = () => Object.values(ops).reduce((n, fn) => n + fn.mock.calls.length, 0);

beforeAll(async () => {
  harness = await createTestDb();
  start = await import("./start");
  await harness.db.execute(sql`INSERT INTO agencies (id, name, slug) VALUES (${NEWCO}, 'Newco Marketing', 'newco')`);
  await harness.db.execute(
    sql`INSERT INTO users (id, agency_id, email, password_hash, role) VALUES
        (${OWNER}, ${NEWCO}, 'owner@newco.test', 'x', 'agency'),
        (${TEAMMATE}, ${NEWCO}, 'mate@newco.test', 'x', 'agency')`,
  );
});

afterAll(async () => {
  await harness?.close();
});

beforeEach(async () => {
  vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "sk_test_verispend");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://dash.example.test");
  for (const fn of Object.values(ops)) fn.mockReset();
  ops.createCustomer.mockResolvedValue({ id: "cus_new", livemode: false, email: "owner@newco.test", name: "Newco Marketing", metadata: {} });
  ops.createTrialSubscription.mockResolvedValue(trialSub());
  ops.createBuyNowCheckout.mockResolvedValue({ id: "cs_test_new", url: "https://checkout.stripe.test/cs_test_new" });
  ops.createPortalSession.mockResolvedValue({ url: "https://billing.stripe.test/p/session" });
  ops.addWaivedSetupFee.mockResolvedValue({ id: "ii_setup" });
  loadCatalog.mockReset();
  loadCatalog.mockResolvedValue(CATALOG);
  record.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  await seed();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("startTrial", () => {
  it("makes the customer (owner's email), the trial subscription and the waived setup fee, and the row reads trialing", async () => {
    const out = await start.startTrial({ agencyId: NEWCO, userId: TEAMMATE, plan: "growth" });

    expect(out).toEqual({ redirect: "/billing?started=trial" });
    expect(ops.createCustomer).toHaveBeenCalledWith({ agencyId: NEWCO, agencyName: "Newco Marketing", email: "owner@newco.test" });
    expect(ops.createTrialSubscription).toHaveBeenCalledWith({
      agencyId: NEWCO,
      customerId: "cus_new",
      plan: CATALOG.plans.growth,
      accounts: 0,
    });
    expect(ops.addWaivedSetupFee).toHaveBeenCalledWith({
      customerId: "cus_new",
      subscriptionId: "sub_trial",
      setupFee: CATALOG.setupFee,
    });
    const row = await rowOf(NEWCO);
    expect(row).toMatchObject({
      status: "trialing",
      plan: "growth",
      livemode: false,
      stripeCustomerId: "cus_new",
      stripeSubscriptionId: "sub_trial",
      stripePriceId: "price_growth",
      unitAmount: 1200,
      quantity: 0,
      setupFeeItemId: "ii_setup",
    });
    expect(row.trialStartedAt).toBeInstanceOf(Date);
    expect(row.planStartedAt).toBeInstanceOf(Date);
    expect(row.trialEnd?.getTime()).toBe(TRIAL_END * 1000);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "billing.trial_started", agencyId: NEWCO, metadata: { plan: "growth" } }),
    );
  });

  it("falls back to the caller's email when the owner is gone", async () => {
    await seed({ ownerUserId: null });
    await start.startTrial({ agencyId: NEWCO, userId: TEAMMATE, plan: "starter" });
    expect(ops.createCustomer).toHaveBeenCalledWith(expect.objectContaining({ email: "mate@newco.test" }));
  });

  it("refuses a second trial (409), before any Stripe call", async () => {
    await start.startTrial({ agencyId: NEWCO, userId: OWNER, plan: "growth" });
    for (const fn of Object.values(ops)) fn.mockClear();

    await expect(start.startTrial({ agencyId: NEWCO, userId: OWNER, plan: "growth" })).rejects.toMatchObject({
      status: 409,
      message: "You already have a plan.",
    });
    expect(stripeCalls()).toBe(0);
  });

  it("refuses a used trial after the plan ended, and a plan that ended without one", async () => {
    await seed({ status: "canceled", trialStartedAt: new Date(), livemode: false, stripeCustomerId: "cus_old" });
    await expect(start.startTrial({ agencyId: NEWCO, userId: OWNER, plan: "growth" })).rejects.toMatchObject({
      status: 409,
      message: "Your free trial has already been used. Choose Buy now.",
    });
    await seed({ status: "canceled", livemode: false, stripeCustomerId: "cus_old" });
    await expect(start.startTrial({ agencyId: NEWCO, userId: OWNER, plan: "growth" })).rejects.toMatchObject({
      status: 409,
    });
    expect(stripeCalls()).toBe(0);
  });

  it("gives the trial back when Stripe fails, so the agency can simply try again", async () => {
    ops.createTrialSubscription.mockRejectedValueOnce(new StripeApiError(500, "api_error", undefined, "boom"));

    await expect(start.startTrial({ agencyId: NEWCO, userId: OWNER, plan: "growth" })).rejects.toBeInstanceOf(StripeApiError);
    const after = await rowOf(NEWCO);
    expect(after.trialStartedAt).toBeNull();
    expect(after.status).toBe("needs_plan");

    await start.startTrial({ agencyId: NEWCO, userId: OWNER, plan: "growth" });
    expect((await rowOf(NEWCO)).status).toBe("trialing");
  });

  it("a double click makes one trial", async () => {
    const results = await Promise.allSettled([
      start.startTrial({ agencyId: NEWCO, userId: OWNER, plan: "growth" }),
      start.startTrial({ agencyId: NEWCO, userId: OWNER, plan: "growth" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(ops.createTrialSubscription).toHaveBeenCalledTimes(1);
  });

  it("a row left over from the other mode starts again (trial offered again, new customer)", async () => {
    await seed({
      status: "active",
      plan: "scale",
      livemode: true,
      stripeCustomerId: "cus_live_old",
      stripeSubscriptionId: "sub_live_old",
      trialStartedAt: new Date("2026-01-01T00:00:00Z"),
    });

    await start.startTrial({ agencyId: NEWCO, userId: OWNER, plan: "growth" });

    expect(ops.createCustomer).toHaveBeenCalledTimes(1);
    expect(await rowOf(NEWCO)).toMatchObject({ status: "trialing", livemode: false, stripeCustomerId: "cus_new" });
  });

  it("is a 404 for an agency without a row", async () => {
    await harness.db.delete(agencyBilling).where(eq(agencyBilling.agencyId, NEWCO));
    await expect(start.startTrial({ agencyId: NEWCO, userId: OWNER, plan: "growth" })).rejects.toMatchObject({ status: 404 });
    expect(stripeCalls()).toBe(0);
  });
});

describe("startCheckout", () => {
  it("opens Checkout with the app's return URLs and stores the session id", async () => {
    await harness.db.execute(
      sql`INSERT INTO clients (name, slug, agency_id, status) VALUES ('One', 'newco-one', ${NEWCO}, 'active')`,
    );
    try {
      const out = await start.startCheckout({ agencyId: NEWCO, userId: OWNER, plan: "scale" });

      expect(out).toEqual({ url: "https://checkout.stripe.test/cs_test_new" });
      expect(ops.createBuyNowCheckout).toHaveBeenCalledWith({
        agencyId: NEWCO,
        customerId: "cus_new",
        plan: CATALOG.plans.scale,
        accounts: 1,
        successUrl: "https://dash.example.test/billing?session_id={CHECKOUT_SESSION_ID}",
        cancelUrl: "https://dash.example.test/billing/plan?canceled=1",
        setupFee: CATALOG.setupFee,
      });
      expect((await rowOf(NEWCO)).lastCheckoutSessionId).toBe("cs_test_new");
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ action: "billing.checkout_started" }));
    } finally {
      await harness.db.execute(sql`DELETE FROM clients WHERE agency_id = ${NEWCO}`);
    }
  });

  it("reuses the stored customer", async () => {
    await seed({ stripeCustomerId: "cus_kept", livemode: false });
    await start.startCheckout({ agencyId: NEWCO, userId: OWNER, plan: "growth" });
    expect(ops.createCustomer).not.toHaveBeenCalled();
    expect(ops.createBuyNowCheckout).toHaveBeenCalledWith(expect.objectContaining({ customerId: "cus_kept" }));
  });

  it("refuses while a plan is live, paused or confirming (409), before any Stripe call", async () => {
    for (const status of ["trialing", "active", "past_due", "unpaid", "paused", "incomplete"]) {
      await seed({ status, livemode: false, stripeCustomerId: "cus_kept", stripeSubscriptionId: "sub_kept" });
      await expect(start.startCheckout({ agencyId: NEWCO, userId: OWNER, plan: "growth" }), status).rejects.toMatchObject({
        status: 409,
        message: "You already have a plan. Use Manage billing to change it.",
      });
    }
    expect(stripeCalls()).toBe(0);
  });

  it("lets an agency whose plan ended buy again", async () => {
    await seed({ status: "canceled", livemode: false, stripeCustomerId: "cus_kept", stripeSubscriptionId: "sub_old" });
    await expect(start.startCheckout({ agencyId: NEWCO, userId: OWNER, plan: "growth" })).resolves.toEqual({
      url: "https://checkout.stripe.test/cs_test_new",
    });
  });

  it("is a 500 when the app's address is unknown, before any Stripe call", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "");
    vi.stubEnv("VERCEL_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    await expect(start.startCheckout({ agencyId: NEWCO, userId: OWNER, plan: "growth" })).rejects.toMatchObject({
      status: 500,
      message: "The app's address isn't configured.",
    });
    expect(stripeCalls()).toBe(0);
  });
});

describe("openPortal", () => {
  it("is a 409 without a customer in this mode", async () => {
    await expect(start.openPortal({ agencyId: NEWCO })).rejects.toMatchObject({ status: 409, message: "Choose a plan first." });
    await seed({ stripeCustomerId: "cus_live_old", livemode: true, status: "active" });
    await expect(start.openPortal({ agencyId: NEWCO })).rejects.toMatchObject({ status: 409 });
    expect(stripeCalls()).toBe(0);
  });

  it("opens the agency's own customer with the Verispend configuration and the flow asked for", async () => {
    await seed({ stripeCustomerId: "cus_kept", stripeSubscriptionId: "sub_kept", livemode: false, status: "trialing" });

    expect(await start.openPortal({ agencyId: NEWCO, flow: "payment_method_update" })).toEqual({
      url: "https://billing.stripe.test/p/session",
    });
    expect(ops.createPortalSession).toHaveBeenCalledWith({
      customerId: "cus_kept",
      configurationId: "bpc_verispend",
      returnUrl: "https://dash.example.test/billing",
      flow: "payment_method_update",
      subscriptionId: "sub_kept",
    });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "billing.portal_opened", metadata: { flow: "payment_method_update" } }),
    );
  });

  it("refuses a plan change for a plan that is paused or over", async () => {
    await seed({ stripeCustomerId: "cus_kept", stripeSubscriptionId: "sub_kept", livemode: false, status: "paused" });
    await expect(start.openPortal({ agencyId: NEWCO, flow: "subscription_update" })).rejects.toMatchObject({ status: 409 });
    // …but a paused agency may still add a card.
    await expect(start.openPortal({ agencyId: NEWCO, flow: "payment_method_update" })).resolves.toBeTruthy();
  });
});

describe("billingFlowFailure", () => {
  it("maps refusals to their status, Verispend off to 501, and Stripe to 502 without its message", async () => {
    const { VerispendNotConfigured } = await import("./config");
    const refusal = start.billingFlowFailure(new start.BillingFlowError(409, "You already have a plan."), "t");
    expect(refusal.status).toBe(409);
    expect(await refusal.json()).toEqual({ error: "You already have a plan." });

    expect(start.billingFlowFailure(new VerispendNotConfigured(), "t").status).toBe(501);

    const stripe = start.billingFlowFailure(new StripeApiError(402, "card_error", "card_declined", "secret detail"), "t");
    expect(stripe.status).toBe(502);
    expect(await stripe.json()).toEqual({ error: start.STRIPE_DOWN });
  });
});
