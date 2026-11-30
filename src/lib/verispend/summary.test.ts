import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "../metrics/__testdb__/harness";
import { agencyBilling } from "@/db/schema";
import type { VsInvoice, VsSubscription } from "./stripe";
import type { VerispendCatalog } from "./catalog";

/**
 * The Billing page's data. The row and the client accounts are real (PGlite);
 * Stripe is faked at `billing-ops` and `catalog`, which is what lets these
 * tests take Stripe away, or make it hang, and check what the page shows then.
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

const ops = vi.hoisted(() => ({
  getSubscription: vi.fn(),
  setItemQuantity: vi.fn(),
  ensureDefaultCard: vi.fn(),
  resumeSubscription: vi.fn(),
  listInvoices: vi.fn(),
  previewNextInvoice: vi.fn(),
}));
vi.mock("./billing-ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./billing-ops")>()),
  getSubscription: (...a: unknown[]) => ops.getSubscription(...a),
  setItemQuantity: (...a: unknown[]) => ops.setItemQuantity(...a),
  ensureDefaultCard: (...a: unknown[]) => ops.ensureDefaultCard(...a),
  resumeSubscription: (...a: unknown[]) => ops.resumeSubscription(...a),
  listInvoices: (...a: unknown[]) => ops.listInvoices(...a),
  previewNextInvoice: (...a: unknown[]) => ops.previewNextInvoice(...a),
}));

const loadCatalog = vi.hoisted(() => vi.fn());
vi.mock("./catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./catalog")>()),
  loadCatalog: (...a: unknown[]) => loadCatalog(...a),
}));

let summary: typeof import("./summary");

const AG = "aaaaaaaa-0000-4000-8000-0000000000a7";
const NOW = new Date("2026-12-10T12:00:00Z");
const sec = (iso: string) => Date.parse(iso) / 1000;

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

function subscription(over: { status?: string; quantity?: number; trialEnd?: number | null; periodEnd?: number; cancelAt?: number | null } = {}): VsSubscription {
  return {
    id: "sub_a",
    status: over.status ?? "active",
    livemode: false,
    created: sec("2026-11-30T09:00:00Z"),
    customer: {
      id: "cus_a",
      email: null,
      name: null,
      metadata: {},
      livemode: false,
      invoice_settings: {
        default_payment_method: { id: "pm_1", type: "card", card: { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2028 } },
      },
    },
    metadata: { verispend_agency_id: AG, verispend_plan: "growth" },
    trial_end: over.trialEnd ?? null,
    cancel_at: over.cancelAt ?? null,
    canceled_at: null,
    default_payment_method: null,
    items: {
      data: [
        {
          id: "si_a",
          quantity: over.quantity ?? 3,
          current_period_start: sec("2026-12-01T00:00:00Z"),
          current_period_end: over.periodEnd ?? sec("2027-01-01T00:00:00Z"),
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

const INVOICE: VsInvoice = {
  id: "in_1",
  number: "VS-0001",
  status: "paid",
  total: 3600,
  amount_due: 3600,
  amount_paid: 3600,
  created: sec("2026-12-01T01:00:00Z"),
  hosted_invoice_url: "https://invoice.stripe.test/in_1",
  invoice_pdf: "https://invoice.stripe.test/in_1.pdf",
  customer: "cus_a",
  lines: {
    data: [
      {
        id: "il_plan",
        amount: 3600,
        quantity: 3,
        description: null,
        pricing: { price_details: { price: "price_growth", product: "verispend_plan_growth" }, unit_amount_decimal: "1200" },
      },
      {
        id: "il_setup",
        amount: 150000,
        quantity: 1,
        description: "Agency setup",
        pricing: { price_details: { price: "price_setup", product: "verispend_setup_fee" }, unit_amount_decimal: "150000" },
        discount_amounts: [{ amount: 150000 }],
      },
    ],
  },
};

async function seedRow(fields: Partial<typeof agencyBilling.$inferInsert>) {
  await harness.db.delete(agencyBilling).where(eq(agencyBilling.agencyId, AG));
  await harness.db.insert(agencyBilling).values({ agencyId: AG, ...fields });
}

const ACTIVE = {
  status: "active",
  plan: "growth",
  livemode: false,
  stripeCustomerId: "cus_a",
  stripeSubscriptionId: "sub_a",
  stripePriceId: "price_growth",
  unitAmount: 1200,
  quantity: 2,
  planStartedAt: new Date("2026-11-30T09:00:00Z"),
  currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
  cardBrand: "Visa",
  cardLast4: "4242",
  cardExpMonth: 8,
  cardExpYear: 2028,
} as const;

beforeAll(async () => {
  harness = await createTestDb();
  summary = await import("./summary");
  // Three billable (active, paused, active) and one archived, which is not billed.
  for (const [slug, status, created] of [
    ["sum-old", "archived", "2026-10-01T00:00:00Z"],
    ["sum-first", "active", "2026-11-20T00:00:00Z"],
    ["sum-second", "paused", "2026-12-05T00:00:00Z"],
    ["sum-third", "active", "2026-12-08T00:00:00Z"],
  ]) {
    await harness.db.execute(
      sql`INSERT INTO clients (name, slug, agency_id, status, created_at) VALUES (${`Client ${slug}`}, ${slug}, ${AG}, ${status}, ${created})`,
    );
  }
});

afterAll(async () => {
  await harness?.close();
});

beforeEach(() => {
  vi.stubEnv("VERISPEND_STRIPE_SECRET_KEY", "sk_test_verispend");
  for (const fn of Object.values(ops)) fn.mockReset();
  ops.getSubscription.mockResolvedValue(subscription({ quantity: 2 }));
  ops.setItemQuantity.mockResolvedValue(undefined);
  ops.ensureDefaultCard.mockResolvedValue(undefined);
  ops.listInvoices.mockResolvedValue([INVOICE]);
  ops.previewNextInvoice.mockResolvedValue({ ...INVOICE, id: "upcoming", status: "draft", amount_due: 3600 });
  loadCatalog.mockReset();
  loadCatalog.mockResolvedValue(CATALOG);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("loadBillingSummary", () => {
  it("an active plan: Stripe's picture, the accounts from the database, the quantity synced", async () => {
    await seedRow(ACTIVE);

    const view = await summary.loadBillingSummary(AG, { now: NOW });

    expect(view).toEqual({
      testMode: true,
      status: "active",
      plan: { id: "growth", name: "Growth", unitAmount: 1200, aiRunsIncluded: 40 },
      clientAccounts: 3,
      monthlyAmount: 3600,
      trialEnd: null,
      nextBillDate: "2027-01-01T00:00:00.000Z",
      nextBillAmount: 3600,
      cancelAt: null,
      card: { brand: "Visa", last4: "4242", expMonth: 8, expYear: 2028 },
      setupFeeWaived: { amount: 150000 },
      invoices: [
        {
          id: "in_1",
          number: "VS-0001",
          date: "2026-12-01T01:00:00.000Z",
          description: "3 client accounts × $12 · agency setup $1,500 waived",
          amount: 3600,
          status: "paid",
          pdfUrl: "https://invoice.stripe.test/in_1.pdf",
          hostedUrl: "https://invoice.stripe.test/in_1",
        },
      ],
      billedClients: [
        { name: "Client sum-third", added: "2026-12-08T00:00:00.000Z", billedFrom: "2027-01-01T00:00:00.000Z", monthly: 1200 },
        { name: "Client sum-second", added: "2026-12-05T00:00:00.000Z", billedFrom: "2027-01-01T00:00:00.000Z", monthly: 1200 },
        { name: "Client sum-first", added: "2026-11-20T00:00:00.000Z", billedFrom: "2026-12-01T00:00:00.000Z", monthly: 1200 },
      ],
      billedClientsTotal: 3,
      stripeError: false,
      canManage: true,
    });
    expect(ops.setItemQuantity).toHaveBeenCalledWith("si_a", 3);
    expect(ops.previewNextInvoice).toHaveBeenCalledWith("sub_a");
    expect(ops.listInvoices).toHaveBeenCalledWith("cus_a", 12);
  });

  it("a trial: the first bill is the 1st after the trial ends, for the accounts there are now; no preview", async () => {
    const trialEnd = sec("2026-12-14T09:00:00Z");
    await seedRow({ ...ACTIVE, status: "trialing", trialEnd: new Date(trialEnd * 1000), cardBrand: null, cardLast4: null, cardExpMonth: null, cardExpYear: null });
    ops.getSubscription.mockResolvedValue(subscription({ status: "trialing", trialEnd, quantity: 3, periodEnd: trialEnd }));

    const view = await summary.loadBillingSummary(AG, { now: NOW });

    expect(view.status).toBe("trialing");
    expect(view.trialEnd).toBe("2026-12-14T09:00:00.000Z");
    expect(view.nextBillDate).toBe("2027-01-01T00:00:00.000Z");
    expect(view.nextBillAmount).toBe(3600);
    expect(ops.previewNextInvoice).not.toHaveBeenCalled();
    // Billed from the first bill after the trial, however early the client was added.
    expect(view.billedClients.map((c) => c.billedFrom)).toEqual([
      "2027-01-01T00:00:00.000Z",
      "2027-01-01T00:00:00.000Z",
      "2027-01-01T00:00:00.000Z",
    ]);
  });

  it("paused: nothing is billed until the next 1st after it resumes, and no amount is promised", async () => {
    const trialEnd = sec("2026-12-04T09:00:00Z");
    await seedRow({ ...ACTIVE, status: "paused", trialEnd: new Date(trialEnd * 1000) });
    ops.getSubscription.mockResolvedValue({
      ...subscription({ status: "paused", trialEnd, quantity: 3 }),
      customer: { id: "cus_a", email: null, name: null, metadata: {}, livemode: false, invoice_settings: { default_payment_method: null } },
    });

    const view = await summary.loadBillingSummary(AG, { now: NOW });

    expect(view.status).toBe("paused");
    expect(view.nextBillDate).toBe("2027-01-01T00:00:00.000Z");
    expect(view.nextBillAmount).toBeNull();
    expect(view.card).toBeNull();
    expect(ops.resumeSubscription).not.toHaveBeenCalled();
  });

  it("a plan set to end before its next bill has no next bill", async () => {
    await seedRow(ACTIVE);
    ops.getSubscription.mockResolvedValue(subscription({ cancelAt: sec("2026-12-31T00:00:00Z") }));

    const view = await summary.loadBillingSummary(AG, { now: NOW });

    expect(view.cancelAt).toBe("2026-12-31T00:00:00.000Z");
    expect(view.nextBillDate).toBeNull();
    expect(view.nextBillAmount).toBeNull();
  });

  it("Stripe down: the stored row is shown, with names and AI runs from the app, and stripeError set", async () => {
    await seedRow(ACTIVE);
    ops.getSubscription.mockRejectedValue(new Error("ECONNRESET"));
    ops.listInvoices.mockRejectedValue(new Error("ECONNRESET"));
    loadCatalog.mockRejectedValue(new Error("ECONNRESET"));

    const view = await summary.loadBillingSummary(AG, { now: NOW });

    expect(view.stripeError).toBe(true);
    expect(view.status).toBe("active");
    expect(view.plan).toEqual({ id: "growth", name: "Growth", unitAmount: 1200, aiRunsIncluded: 40 });
    expect(view.clientAccounts).toBe(3);
    expect(view.monthlyAmount).toBe(3600);
    expect(view.nextBillDate).toBe("2027-01-01T00:00:00.000Z");
    expect(view.nextBillAmount).toBe(3600);
    expect(view.card).toEqual({ brand: "Visa", last4: "4242", expMonth: 8, expYear: 2028 });
    expect(view.invoices).toEqual([]);
    expect(view.setupFeeWaived).toBeNull();
    expect(view.canManage).toBe(true);
  });

  it("🔴 Stripe hanging: the page gets the stored row after the 4-second bound, not a spinner forever", async () => {
    await seedRow(ACTIVE);
    ops.getSubscription.mockReturnValue(new Promise(() => {}));

    const started = Date.now();
    const view = await summary.loadBillingSummary(AG, { now: NOW });

    expect(Date.now() - started).toBeLessThan(8_000);
    expect(view.stripeError).toBe(true);
    expect(view.status).toBe("active");
    // What did answer in time is still used.
    expect(view.invoices).toHaveLength(1);
    expect(view.plan?.name).toBe("Growth");
  }, 15_000);

  it("throws for an agency without a row (the page shows its 'unavailable' state)", async () => {
    await expect(summary.loadBillingSummary("aaaaaaaa-0000-4000-8000-0000000000ff", { now: NOW })).rejects.toThrow();
    expect(ops.getSubscription).not.toHaveBeenCalled();
  });
});
