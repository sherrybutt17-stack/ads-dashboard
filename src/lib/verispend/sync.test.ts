import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "../metrics/__testdb__/harness";
import { agencyBilling } from "@/db/schema";
import { StripeApiError } from "@/lib/stripe/client";
import type { VsCheckoutSession, VsSubscription } from "./stripe";
import type { VerispendCatalog } from "./catalog";

/**
 * The one place a row is rewritten from Stripe, and the quantity sync.
 *
 * The store is real (PGlite); the Stripe calls are faked at `billing-ops`, so
 * each test states exactly which calls happen — and which must never.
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
  getSubscription: vi.fn(),
  getCheckoutSession: vi.fn(),
  setItemQuantity: vi.fn(),
  resumeSubscription: vi.fn(),
  cancelSubscriptionNow: vi.fn(),
  ensureDefaultCard: vi.fn(),
  addWaivedSetupFee: vi.fn(),
}));
vi.mock("./billing-ops", async (importOriginal) => ({
  // planItem, cardFrom and the rest of the pure helpers stay real.
  ...(await importOriginal<typeof import("./billing-ops")>()),
  getSubscription: (...a: unknown[]) => ops.getSubscription(...a),
  getCheckoutSession: (...a: unknown[]) => ops.getCheckoutSession(...a),
  setItemQuantity: (...a: unknown[]) => ops.setItemQuantity(...a),
  resumeSubscription: (...a: unknown[]) => ops.resumeSubscription(...a),
  cancelSubscriptionNow: (...a: unknown[]) => ops.cancelSubscriptionNow(...a),
  ensureDefaultCard: (...a: unknown[]) => ops.ensureDefaultCard(...a),
  addWaivedSetupFee: (...a: unknown[]) => ops.addWaivedSetupFee(...a),
}));

const loadCatalog = vi.hoisted(() => vi.fn());
vi.mock("./catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./catalog")>()),
  loadCatalog: (...a: unknown[]) => loadCatalog(...a),
}));

let sync: typeof import("./sync");

const A = "aaaaaaaa-0000-4000-8000-0000000000a1"; // on Verispend, test mode
const B = "aaaaaaaa-0000-4000-8000-0000000000b2"; // on Verispend, test mode
const LIVE_ROW = "aaaaaaaa-0000-4000-8000-0000000000c3"; // a row from live mode
const REFLEXION = "aaaaaaaa-0000-4000-8000-0000000000d4"; // existed before: no row

const DEC_1 = Date.UTC(2026, 11, 1) / 1000;
const NOV_30 = Date.UTC(2026, 10, 30) / 1000;

const run = (q: string) => harness.db.execute(sql.raw(q));

const CATALOG = {
  mode: "test",
  plans: {
    starter: { id: "starter", name: "Starter", priceId: "price_starter", unitAmount: 700, aiRunsIncluded: 10, maxRunsPerAccount: 30 },
    growth: { id: "growth", name: "Growth", priceId: "price_growth", unitAmount: 1200, aiRunsIncluded: 40, maxRunsPerAccount: 120 },
    scale: { id: "scale", name: "Scale", priceId: "price_scale", unitAmount: 1800, aiRunsIncluded: 100, maxRunsPerAccount: 300 },
  },
  setupFee: { priceId: "price_setup", productId: "verispend_setup_fee", amount: 150000, couponId: "verispend_setup_waived" },
  portalConfigurationId: "bpc_1",
  loadedAt: 0,
} as unknown as VerispendCatalog;

function subscription(over: {
  id?: string;
  agency?: string;
  status?: string;
  quantity?: number;
  card?: boolean;
  product?: string;
  trialEnd?: number | null;
  cancelAt?: number | null;
  customer?: string;
} = {}): VsSubscription {
  const pm = over.card
    ? { id: "pm_1", type: "card", card: { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2028 } }
    : null;
  return {
    id: over.id ?? "sub_a",
    status: over.status ?? "active",
    livemode: false,
    created: NOV_30,
    customer: {
      id: over.customer ?? "cus_a",
      email: null,
      name: null,
      metadata: {},
      livemode: false,
      invoice_settings: { default_payment_method: pm },
    },
    metadata: { verispend_agency_id: over.agency ?? A, verispend_plan: "growth" },
    trial_end: over.trialEnd ?? null,
    cancel_at: over.cancelAt ?? null,
    canceled_at: null,
    default_payment_method: null,
    items: {
      data: [
        {
          id: `si_${(over.id ?? "sub_a").replace(/^sub_/, "")}`,
          quantity: over.quantity ?? 1,
          current_period_start: NOV_30,
          current_period_end: DEC_1,
          price: {
            id: "price_growth",
            lookup_key: "verispend_growth_monthly",
            unit_amount: 1200,
            currency: "usd",
            active: true,
            billing_scheme: "per_unit",
            type: "recurring",
            recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
            product: over.product ?? "verispend_plan_growth",
            metadata: {},
          },
        },
      ],
    },
  };
}

function checkoutSession(over: Partial<VsCheckoutSession> = {}): VsCheckoutSession {
  return {
    id: "cs_test_1",
    url: "https://checkout.stripe.test/cs_test_1",
    status: "complete",
    mode: "subscription",
    livemode: false,
    payment_status: "no_payment_required",
    customer: "cus_a",
    subscription: "sub_a",
    client_reference_id: A,
    metadata: { verispend_agency_id: A, verispend_plan: "growth" },
    ...over,
  };
}

async function rowOf(agencyId: string) {
  const [row] = await harness.db.select().from(agencyBilling).where(eq(agencyBilling.agencyId, agencyId));
  return row;
}

/** A row as sign-up writes it, then whatever the test needs on top. */
async function seed(agencyId: string, fields: Partial<typeof agencyBilling.$inferInsert> = {}) {
  await harness.db.delete(agencyBilling).where(eq(agencyBilling.agencyId, agencyId));
  await harness.db.insert(agencyBilling).values({ agencyId, ...fields });
}

/** Clients: `statuses` in order, all in one agency. */
async function clientsFor(agencyId: string, statuses: string[]) {
  await run(`DELETE FROM clients WHERE agency_id = '${agencyId}'`);
  for (const [i, status] of statuses.entries()) {
    const slug = `${agencyId.slice(-4)}-${i}`;
    await run(`INSERT INTO clients (name, slug, agency_id, status) VALUES ('Client ${slug}', '${slug}', '${agencyId}', '${status}')`);
  }
}

const OWN = { stripeCustomerId: "cus_a", stripeSubscriptionId: "sub_a", livemode: false } as const;

beforeAll(async () => {
  harness = await createTestDb();
  sync = await import("./sync");
});

afterAll(async () => {
  await harness?.close();
});

beforeEach(() => {
  vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "sk_test_verispend");
  for (const fn of Object.values(ops)) fn.mockReset();
  ops.setItemQuantity.mockResolvedValue(undefined);
  ops.ensureDefaultCard.mockResolvedValue(undefined);
  ops.addWaivedSetupFee.mockResolvedValue({ id: "ii_setup" });
  ops.cancelSubscriptionNow.mockResolvedValue(undefined);
  loadCatalog.mockReset();
  loadCatalog.mockResolvedValue(CATALOG);
  record.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("refreshAgencyFromStripe", () => {
  it("rewrites the row from the subscription and audits the status change", async () => {
    await seed(A, { ...OWN, status: "trialing", plan: "growth" });
    ops.getSubscription.mockResolvedValue(subscription({ status: "active", quantity: 3, card: true }));

    const row = await sync.refreshAgencyFromStripe(A);

    expect(ops.getSubscription).toHaveBeenCalledWith("sub_a");
    expect(row).toMatchObject({
      status: "active",
      plan: "growth",
      stripePriceId: "price_growth",
      unitAmount: 1200,
      quantity: 3,
      livemode: false,
      cardBrand: "Visa",
      cardLast4: "4242",
      cardExpMonth: 8,
      cardExpYear: 2028,
      trialEnd: null,
      cancelAt: null,
    });
    expect(row!.currentPeriodEnd?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(row!.stripeSyncedAt).toBeInstanceOf(Date);
    expect((await rowOf(A)).status).toBe("active");
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "billing.status_changed",
        agencyId: A,
        metadata: expect.objectContaining({ from: "trialing", to: "active", plan: "growth" }),
      }),
    );
    // A refresh alone never writes to Stripe.
    expect(ops.setItemQuantity).not.toHaveBeenCalled();
  });

  it("🔴 refuses a subscription whose metadata names another agency: nothing is written", async () => {
    await seed(A, { ...OWN, status: "trialing", plan: "growth" });
    ops.getSubscription.mockResolvedValue(subscription({ agency: B, status: "canceled" }));

    const row = await sync.refreshAgencyFromStripe(A, { syncQuantity: true });

    expect(row?.status).toBe("trialing");
    expect((await rowOf(A)).status).toBe("trialing");
    expect(ops.setItemQuantity).not.toHaveBeenCalled();
    expect(ops.resumeSubscription).not.toHaveBeenCalled();
  });

  it("never asks Stripe about ids stored in the other mode", async () => {
    await seed(LIVE_ROW, { stripeCustomerId: "cus_live", stripeSubscriptionId: "sub_live", livemode: true, status: "active" });
    const row = await sync.refreshAgencyFromStripe(LIVE_ROW, { syncQuantity: true });
    expect(row?.status).toBe("active");
    expect(ops.getSubscription).not.toHaveBeenCalled();
  });

  it("is null for an agency with no row, with no Stripe call", async () => {
    expect(await sync.refreshAgencyFromStripe(REFLEXION)).toBeNull();
    expect(ops.getSubscription).not.toHaveBeenCalled();
  });

  it("resumes a paused subscription once a card is on file, keeping the 1st, then syncs the quantity", async () => {
    await seed(A, { ...OWN, status: "paused", plan: "growth", quantity: 1 });
    await clientsFor(A, ["active", "active"]);
    ops.getSubscription
      .mockResolvedValueOnce(subscription({ status: "paused", card: true, quantity: 1 }))
      .mockResolvedValueOnce(subscription({ status: "active", card: true, quantity: 1 }));
    ops.resumeSubscription.mockResolvedValue(subscription({ status: "active" }));

    const row = await sync.refreshAgencyFromStripe(A);

    expect(ops.resumeSubscription).toHaveBeenCalledWith("sub_a");
    expect(row?.status).toBe("active");
    expect(ops.setItemQuantity).toHaveBeenCalledWith("si_a", 2);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ from: "paused", to: "active", resumed: true }) }),
    );
  });

  it("a resume that lost the race to another delivery is not a failure; a real resume failure still throws", async () => {
    await seed(A, { ...OWN, status: "paused", plan: "growth", quantity: 2 });
    await clientsFor(A, ["active", "active"]);
    ops.getSubscription
      .mockResolvedValueOnce(subscription({ status: "paused", card: true, quantity: 2 }))
      .mockResolvedValue(subscription({ status: "active", card: true, quantity: 2 }));
    ops.resumeSubscription.mockRejectedValue(
      new StripeApiError(400, "invalid_request_error", "subscription_not_paused", "Only a paused subscription can be resumed."),
    );
    expect((await sync.refreshAgencyFromStripe(A))?.status).toBe("active");

    await seed(A, { ...OWN, status: "paused", plan: "growth", quantity: 2 });
    ops.getSubscription.mockReset();
    ops.getSubscription.mockResolvedValue(subscription({ status: "paused", card: true, quantity: 2 }));
    ops.resumeSubscription.mockRejectedValue(new StripeApiError(500, "api_error", undefined, "boom"));
    await expect(sync.refreshAgencyFromStripe(A)).rejects.toBeInstanceOf(StripeApiError);
    expect((await rowOf(A)).status).toBe("paused");
  });

  it("does not resume a paused subscription without a card (after trying to make an attached one the default)", async () => {
    await seed(A, { ...OWN, status: "paused", plan: "growth" });
    ops.getSubscription.mockResolvedValue(subscription({ status: "paused", card: false }));

    const row = await sync.refreshAgencyFromStripe(A);

    expect(ops.ensureDefaultCard).toHaveBeenCalledTimes(1);
    expect(ops.resumeSubscription).not.toHaveBeenCalled();
    expect(row?.status).toBe("paused");
    expect(row?.cardLast4).toBeNull();
  });
});

describe("the quantity", () => {
  it("is set to the non-archived client accounts — paused ones count — with no proration call of its own", async () => {
    await seed(A, { ...OWN, status: "active", plan: "growth", quantity: 1 });
    await clientsFor(A, ["active", "paused", "archived"]);
    ops.getSubscription.mockResolvedValue(subscription({ quantity: 1 }));

    const result = await sync.syncAgencyQuantity(A);

    expect(result).toEqual({ subscription: "sub_a", status: "updated", from: 1, to: 2 });
    expect(ops.setItemQuantity).toHaveBeenCalledWith("si_a", 2);
    expect((await rowOf(A)).quantity).toBe(2);
  });

  it("is left alone when it already matches", async () => {
    await seed(A, { ...OWN, status: "active", plan: "growth", quantity: 2 });
    await clientsFor(A, ["active", "active"]);
    ops.getSubscription.mockResolvedValue(subscription({ quantity: 2 }));

    expect(await sync.syncAgencyQuantity(A)).toEqual({ subscription: "sub_a", status: "unchanged", to: 2 });
    expect(ops.setItemQuantity).not.toHaveBeenCalled();
  });

  it("🔴 is never written to a subscription that names another agency", async () => {
    await seed(A, { ...OWN, status: "active", plan: "growth" });
    await clientsFor(A, ["active", "active", "active"]);
    ops.getSubscription.mockResolvedValue(subscription({ agency: REFLEXION, quantity: 40 }));

    expect(await sync.syncAgencyQuantity(A)).toMatchObject({ status: "failed", reason: "metadata mismatch" });
    expect(ops.setItemQuantity).not.toHaveBeenCalled();
  });

  it("skips a paused subscription (it bills nothing until it resumes)", async () => {
    await seed(A, { ...OWN, status: "paused", plan: "growth" });
    await clientsFor(A, ["active", "active"]);
    ops.getSubscription.mockResolvedValue(subscription({ status: "paused", quantity: 1 }));

    expect(await sync.syncAgencyQuantity(A)).toMatchObject({ status: "skipped" });
    expect(ops.setItemQuantity).not.toHaveBeenCalled();
  });

  it("reports a Stripe failure instead of throwing", async () => {
    await seed(A, { ...OWN, status: "active", plan: "growth", quantity: 1 });
    await clientsFor(A, ["active", "active"]);
    ops.getSubscription.mockResolvedValue(subscription({ quantity: 1 }));
    ops.setItemQuantity.mockRejectedValue(new Error("boom"));

    expect(await sync.syncAgencyQuantity(A)).toMatchObject({ subscription: "sub_a", status: "failed" });
  });

  it("the daily run takes every row in this mode, refreshes it, and one failure does not stop the rest", async () => {
    await run("DELETE FROM agency_billing");
    await seed(A, { ...OWN, status: "active", plan: "growth", quantity: 1 });
    await seed(B, { stripeCustomerId: "cus_b", stripeSubscriptionId: "sub_b", livemode: false, status: "trialing", plan: "growth", quantity: 0 });
    await seed(LIVE_ROW, { stripeCustomerId: "cus_live", stripeSubscriptionId: "sub_live", livemode: true, status: "active" });
    await clientsFor(A, ["active", "active"]);
    await clientsFor(B, ["active"]);
    ops.getSubscription.mockImplementation(async (id: string) => {
      if (id === "sub_a") throw new Error("Stripe is down for A");
      if (id === "sub_b") return subscription({ id: "sub_b", agency: B, customer: "cus_b", status: "trialing", quantity: 0 });
      throw new Error(`unexpected subscription ${id}`);
    });

    const results = await sync.syncAllQuantities();

    expect(results).toHaveLength(2);
    expect(results).toContainEqual(expect.objectContaining({ subscription: "sub_a", status: "failed" }));
    expect(results).toContainEqual({ subscription: "sub_b", status: "updated", from: 0, to: 1 });
    expect(ops.getSubscription).not.toHaveBeenCalledWith("sub_live");
    expect(ops.setItemQuantity).toHaveBeenCalledTimes(1);
    expect(ops.setItemQuantity).toHaveBeenCalledWith("si_b", 1);
  });

  it("onClientCountChanged: no Stripe call for an agency without a row, and it never throws", async () => {
    await sync.onClientCountChanged(REFLEXION);
    expect(ops.getSubscription).not.toHaveBeenCalled();

    await seed(A, { ...OWN, status: "active", plan: "growth", quantity: 1 });
    ops.getSubscription.mockRejectedValue(new Error("network"));
    await expect(sync.onClientCountChanged(A)).resolves.toBeUndefined();

    vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "");
    ops.getSubscription.mockClear();
    await sync.onClientCountChanged(A);
    expect(ops.getSubscription).not.toHaveBeenCalled();
  });
});

describe("applyCheckoutSession", () => {
  beforeEach(async () => {
    await seed(A, { stripeCustomerId: "cus_a", livemode: false, status: "needs_plan", lastCheckoutSessionId: "cs_test_1" });
    await clientsFor(A, ["active", "active", "active"]);
  });

  it("starts the plan: stores the subscription, makes the card the default, syncs the quantity, adds the waived setup fee once", async () => {
    ops.getCheckoutSession.mockResolvedValue(checkoutSession());
    ops.getSubscription.mockResolvedValue(subscription({ quantity: 1, card: true }));

    expect(await sync.applyCheckoutSession(A, "cs_test_1")).toBe("applied");

    const row = await rowOf(A);
    expect(row).toMatchObject({
      status: "active",
      plan: "growth",
      stripeCustomerId: "cus_a",
      stripeSubscriptionId: "sub_a",
      quantity: 3,
      setupFeeItemId: "ii_setup",
      lastCheckoutSessionId: null,
    });
    expect(row.planStartedAt).toBeInstanceOf(Date);
    expect(ops.ensureDefaultCard).toHaveBeenCalledTimes(1);
    expect(ops.setItemQuantity).toHaveBeenCalledWith("si_a", 3);
    expect(ops.addWaivedSetupFee).toHaveBeenCalledWith({
      customerId: "cus_a",
      subscriptionId: "sub_a",
      setupFee: CATALOG.setupFee,
    });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "billing.plan_started", metadata: { mode: "buy", plan: "growth" } }),
    );

    // The return page after the webhook (or the other way round): nothing new.
    record.mockClear();
    ops.getSubscription.mockResolvedValue(subscription({ quantity: 3, card: true }));
    expect(await sync.applyCheckoutSession(A, "cs_test_1")).toBe("applied");
    expect(ops.addWaivedSetupFee).toHaveBeenCalledTimes(1);
    expect(record).not.toHaveBeenCalledWith(expect.objectContaining({ action: "billing.plan_started" }));
  });

  it("is a mismatch for a session that names another agency, and stores nothing", async () => {
    ops.getCheckoutSession.mockResolvedValue(
      checkoutSession({ client_reference_id: B, metadata: { verispend_agency_id: B } }),
    );
    expect(await sync.applyCheckoutSession(A, "cs_test_1")).toBe("mismatch");
    expect((await rowOf(A)).stripeSubscriptionId).toBeNull();
    expect(ops.getSubscription).not.toHaveBeenCalled();
  });

  it("is a mismatch when the reference and the metadata disagree", async () => {
    ops.getCheckoutSession.mockResolvedValue(checkoutSession({ metadata: { verispend_agency_id: B } }));
    expect(await sync.applyCheckoutSession(A, "cs_test_1")).toBe("mismatch");
  });

  it("is a mismatch for a session from the other mode, or for another customer", async () => {
    ops.getCheckoutSession.mockResolvedValue(checkoutSession({ livemode: true }));
    expect(await sync.applyCheckoutSession(A, "cs_test_1")).toBe("mismatch");
    ops.getCheckoutSession.mockResolvedValue(checkoutSession({ customer: "cus_somebody_else" }));
    expect(await sync.applyCheckoutSession(A, "cs_test_1")).toBe("mismatch");
    expect((await rowOf(A)).stripeSubscriptionId).toBeNull();
  });

  it("is not_complete while Stripe has not finished the session", async () => {
    ops.getCheckoutSession.mockResolvedValue(checkoutSession({ status: "open", subscription: null }));
    expect(await sync.applyCheckoutSession(A, "cs_test_1")).toBe("not_complete");
    expect((await rowOf(A)).lastCheckoutSessionId).toBe("cs_test_1");
  });

  it("forgets an expired session", async () => {
    ops.getCheckoutSession.mockResolvedValue(checkoutSession({ status: "expired", subscription: null }));
    expect(await sync.applyCheckoutSession(A, "cs_test_1")).toBe("mismatch");
    expect((await rowOf(A)).lastCheckoutSessionId).toBeNull();
  });

  it("cancels the second subscription when two Checkout tabs were both paid", async () => {
    await seed(A, { ...OWN, status: "active", plan: "growth" });
    ops.getCheckoutSession.mockResolvedValue(checkoutSession({ id: "cs_test_2", subscription: "sub_dup" }));
    ops.getSubscription.mockImplementation(async (id: string) =>
      id === "sub_a" ? subscription({ status: "active" }) : subscription({ id: "sub_dup", status: "active" }),
    );

    expect(await sync.applyCheckoutSession(A, "cs_test_2")).toBe("applied");

    expect(ops.cancelSubscriptionNow).toHaveBeenCalledWith("sub_dup");
    expect((await rowOf(A)).stripeSubscriptionId).toBe("sub_a");
    expect(ops.addWaivedSetupFee).not.toHaveBeenCalled();
  });

  it("🔴 does not replace the stored subscription when Stripe cannot say whether it is live", async () => {
    await seed(A, { ...OWN, status: "active", plan: "growth" });
    ops.getCheckoutSession.mockResolvedValue(checkoutSession({ id: "cs_test_2", subscription: "sub_dup" }));
    ops.getSubscription.mockRejectedValue(new Error("timeout"));

    await expect(sync.applyCheckoutSession(A, "cs_test_2")).rejects.toThrow("timeout");
    expect((await rowOf(A)).stripeSubscriptionId).toBe("sub_a");
    expect(ops.cancelSubscriptionNow).not.toHaveBeenCalled();
  });

  it("a failed setup-fee line is released for the next caller, and the plan still starts", async () => {
    ops.getCheckoutSession.mockResolvedValue(checkoutSession());
    ops.getSubscription.mockResolvedValue(subscription({ quantity: 3, card: true }));
    ops.addWaivedSetupFee.mockRejectedValueOnce(new Error("stripe 500"));

    expect(await sync.applyCheckoutSession(A, "cs_test_1")).toBe("applied");
    expect((await rowOf(A)).setupFeeItemId).toBeNull();

    expect(await sync.applyCheckoutSession(A, "cs_test_1")).toBe("applied");
    expect((await rowOf(A)).setupFeeItemId).toBe("ii_setup");
  });
});
