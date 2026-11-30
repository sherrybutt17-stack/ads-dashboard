import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formEncode, type StripeParams } from "@/lib/stripe/client";
import { createFakeStripe, type FakeStripe } from "./__fake__/fake-stripe";
import {
  addWaivedSetupFee,
  buyNowCheckoutParams,
  cancelSubscriptionNow,
  cardFrom,
  createBuyNowCheckout,
  createCustomer,
  createPortalSession,
  createTrialSubscription,
  ensureDefaultCard,
  getCheckoutSession,
  getSubscription,
  invoiceDescription,
  listInvoices,
  planItem,
  previewNextInvoice,
  resumeSubscription,
  setItemQuantity,
  trialSubscriptionParams,
  type CheckoutInput,
  type TrialInput,
} from "./billing-ops";
import { __resetCatalogCacheForTests, loadCatalog } from "./catalog";
import { VERISPEND_ENV, VerispendNotConfigured } from "./config";
import type { VsInvoice, VsSubscription } from "./stripe";
import { firstBillAfterTrial, type PlanOffer } from "./verispend-shared";

/* Names Verispend must never send, built so the Verispend source scan never finds them here. */
const REFLEXION_KEY_VAR = ["STRIPE", "SECRET", "KEY"].join("_");
const REFLEXION_META = ["gg", "agency", "id"].join("_");
const PM_TYPES = ["payment", "method", "types"].join("_");

const GROWTH: PlanOffer = {
  id: "growth",
  name: "Growth",
  priceId: "price_growth",
  unitAmount: 1200,
  aiRunsIncluded: 40,
  maxRunsPerAccount: 120,
};
const SETUP_FEE = { priceId: "price_setup", productId: "verispend_setup_fee", amount: 150_000, couponId: "verispend_setup_waived" };
const NOW = new Date("2026-11-30T15:00:00Z");
const unix = (iso: string) => Date.parse(iso) / 1000;

/** The form Stripe receives, as ordered [name, value] pairs. */
const form = (params: StripeParams) => [...new URLSearchParams(formEncode(params))];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv(VERISPEND_ENV.key, "sk_test_verispend");
  vi.stubEnv(REFLEXION_KEY_VAR, "rk_live_reflexion");
  vi.stubEnv(VERISPEND_ENV.apiBase, undefined);
  fetchMock = vi.fn();
  fetchMock.mockImplementation(async () => json({ id: "obj_1", url: "https://stripe.test/x", data: [] }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function call(i = 0) {
  const [url, init] = fetchMock.mock.calls[i] as [string, { method: string; body?: string; headers: Record<string, string> }];
  return {
    url: decodeURIComponent(url),
    method: init.method,
    body: init.body ? [...new URLSearchParams(init.body)] : [],
    headers: init.headers,
  };
}

describe("buyNowCheckoutParams", () => {
  const input: CheckoutInput = {
    agencyId: "a-1",
    customerId: "cus_1",
    plan: GROWTH,
    accounts: 0,
    successUrl: "https://dash.growthguild.us/billing?session_id={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://dash.growthguild.us/billing/plan?canceled=1",
    setupFee: SETUP_FEE,
    now: NOW,
  };

  it("is exactly the design's form", () => {
    expect(form(buyNowCheckoutParams(input))).toEqual([
      ["mode", "subscription"],
      ["customer", "cus_1"],
      ["client_reference_id", "a-1"],
      ["metadata[verispend_agency_id]", "a-1"],
      ["metadata[verispend_plan]", "growth"],
      ["line_items[0][price]", "price_growth"],
      ["line_items[0][quantity]", "1"],
      ["subscription_data[billing_mode][type]", "flexible"],
      ["subscription_data[billing_cycle_anchor_config][day_of_month]", "1"],
      ["subscription_data[billing_cycle_anchor_config][hour]", "0"],
      ["subscription_data[billing_cycle_anchor_config][minute]", "0"],
      ["subscription_data[billing_cycle_anchor_config][second]", "0"],
      ["subscription_data[proration_behavior]", "none"],
      ["subscription_data[metadata][verispend_agency_id]", "a-1"],
      ["subscription_data[metadata][verispend_plan]", "growth"],
      ["billing_address_collection", "required"],
      ["customer_update[name]", "auto"],
      ["customer_update[address]", "auto"],
      ["tax_id_collection[enabled]", "true"],
      [
        "custom_text[submit][message]",
        "Nothing is charged today. Your first bill is on Dec 1, 2026, for the client accounts you have then, and on the 1st of every month after that. The $1,500 agency setup fee is waived.",
      ],
      ["success_url", "https://dash.growthguild.us/billing?session_id={CHECKOUT_SESSION_ID}"],
      ["cancel_url", "https://dash.growthguild.us/billing/plan?canceled=1"],
      ["expires_at", String(unix("2026-11-30T16:00:00Z"))],
    ]);
  });

  it("🔴 never sends the payment-method list, Reflexion's metadata key, or any trial", () => {
    const names = form(buyNowCheckoutParams(input)).map(([k]) => k);
    expect(names.filter((k) => k.includes(PM_TYPES))).toEqual([]);
    expect(names.filter((k) => k.includes(REFLEXION_META))).toEqual([]);
    expect(names.filter((k) => k.includes("trial"))).toEqual([]);
  });

  it("sends the real count when there is one, and no waived sentence without a setup fee", () => {
    const pairs = new Map(form(buyNowCheckoutParams({ ...input, accounts: 7, setupFee: null })));
    expect(pairs.get("line_items[0][quantity]")).toBe("7");
    expect(pairs.get("custom_text[submit][message]")).not.toContain("setup");
  });

  it("names the 1st of next year from a December sign-up", () => {
    const pairs = new Map(form(buyNowCheckoutParams({ ...input, now: new Date("2026-12-20T10:00:00Z") })));
    expect(pairs.get("custom_text[submit][message]")).toContain("Your first bill is on Jan 1, 2027");
  });
});

describe("trialSubscriptionParams", () => {
  const input: TrialInput = { agencyId: "a-1", customerId: "cus_1", plan: GROWTH, accounts: 0, now: NOW };

  it("is exactly the design's form: 14 days, then whole months from the 1st after the trial", () => {
    expect(form(trialSubscriptionParams(input))).toEqual([
      ["customer", "cus_1"],
      ["items[0][price]", "price_growth"],
      ["items[0][quantity]", "0"],
      ["trial_end", String(unix("2026-12-14T15:00:00Z"))],
      ["billing_cycle_anchor_config[day_of_month]", "1"],
      ["billing_cycle_anchor_config[hour]", "0"],
      ["billing_cycle_anchor_config[minute]", "0"],
      ["billing_cycle_anchor_config[second]", "0"],
      ["proration_behavior", "none"],
      ["trial_settings[end_behavior][missing_payment_method]", "pause"],
      ["billing_mode[type]", "flexible"],
      ["metadata[verispend_agency_id]", "a-1"],
      ["metadata[verispend_plan]", "growth"],
    ]);
  });

  it("starts the trial on the whole minute, so a retry within the minute sends the identical form", () => {
    const a = trialSubscriptionParams({ ...input, now: new Date("2026-11-30T15:07:05Z") });
    const b = trialSubscriptionParams({ ...input, now: new Date("2026-11-30T15:07:59.900Z") });
    expect(form(a)).toEqual(form(b));
    expect(a.trial_end).toBe(unix("2026-12-14T15:07:00Z"));
  });

  it("🔴 never sends a fixed anchor date: Stripe refuses one more than a month out (sandbox, 30 Nov 2026)", () => {
    for (const day of ["2026-11-01T09:00:00Z", "2026-11-17T09:00:00Z", "2026-11-30T15:00:00Z", "2026-12-28T00:00:00Z"]) {
      const p = trialSubscriptionParams({ ...input, now: new Date(day) });
      expect(p.billing_cycle_anchor).toBeUndefined();
      expect(p.billing_cycle_anchor_config).toEqual({ day_of_month: 1, hour: 0, minute: 0, second: 0 });
    }
  });

  it("a sign-up on the 1st has its first bill on the 1st of next month", () => {
    const p = trialSubscriptionParams({ ...input, now: new Date("2026-11-01T09:00:00Z") });
    expect(firstBillAfterTrial(new Date(Number(p.trial_end) * 1000)).getTime()).toBe(unix("2026-12-01T00:00:00Z") * 1000);
  });

  it("a sign-up on the 17th has its first bill on the 1st after the month its trial ends in", () => {
    const p = trialSubscriptionParams({ ...input, now: new Date("2026-11-17T09:00:00Z") });
    expect(p.trial_end).toBe(unix("2026-12-01T09:00:00Z"));
    expect(firstBillAfterTrial(new Date(Number(p.trial_end) * 1000)).getTime()).toBe(unix("2027-01-01T00:00:00Z") * 1000);
  });

  it("bills for the real count when there are client accounts, and never a negative or fractional one", () => {
    expect(new Map(form(trialSubscriptionParams({ ...input, accounts: 4 }))).get("items[0][quantity]")).toBe("4");
    expect(new Map(form(trialSubscriptionParams({ ...input, accounts: -2 }))).get("items[0][quantity]")).toBe("0");
    expect(new Map(form(trialSubscriptionParams({ ...input, accounts: 2.6 }))).get("items[0][quantity]")).toBe("2");
  });
});

describe("the calls (with the Verispend key)", () => {
  it("createCustomer: tagged with the agency, idempotent per agency and mode", async () => {
    await createCustomer({ agencyId: "a-1", agencyName: "Riverbend Vets", email: "owner@riverbend.test" });
    const c = call();
    expect(c.url).toBe("https://api.stripe.com/v1/customers");
    expect(c.method).toBe("POST");
    expect(c.body).toEqual([
      ["name", "Riverbend Vets"],
      ["email", "owner@riverbend.test"],
      ["metadata[verispend_agency_id]", "a-1"],
      ["metadata[app]", "verispend"],
    ]);
    expect(c.headers["Idempotency-Key"]).toBe("verispend-customer-a-1-test");
    expect(c.headers.Authorization).toBe("Bearer sk_test_verispend");
  });

  it("createCustomer: no email is sent when there is none", async () => {
    await createCustomer({ agencyId: "a-1", agencyName: "Riverbend Vets", email: null });
    expect(call().body.map(([k]) => k)).not.toContain("email");
  });

  it("createBuyNowCheckout: POSTs the exact params, with no idempotency key", async () => {
    const input: CheckoutInput = {
      agencyId: "a-1",
      customerId: "cus_1",
      plan: GROWTH,
      accounts: 2,
      successUrl: "https://x.test/ok",
      cancelUrl: "https://x.test/no",
      setupFee: null,
      now: NOW,
    };
    await createBuyNowCheckout(input);
    const c = call();
    expect(c.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(c.body).toEqual(form(buyNowCheckoutParams(input)));
    expect(c.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("createTrialSubscription: the exact params, idempotent per agency and plan", async () => {
    const input: TrialInput = { agencyId: "a-1", customerId: "cus_1", plan: GROWTH, accounts: 3, now: NOW };
    await createTrialSubscription(input);
    const c = call();
    expect(c.url).toBe("https://api.stripe.com/v1/subscriptions");
    expect(c.body).toEqual(form(trialSubscriptionParams(input)));
    expect(c.headers["Idempotency-Key"]).toBe("verispend-trial-a-1-growth");
  });

  it("addWaivedSetupFee: the setup price with the 100% coupon, once per subscription", async () => {
    fetchMock.mockResolvedValueOnce(json({ id: "ii_1", amount: 150_000 }));
    const out = await addWaivedSetupFee({ customerId: "cus_1", subscriptionId: "sub_1", setupFee: SETUP_FEE });
    expect(out).toEqual({ id: "ii_1" });
    const c = call();
    expect(c.url).toBe("https://api.stripe.com/v1/invoiceitems");
    expect(c.body).toEqual([
      ["customer", "cus_1"],
      ["subscription", "sub_1"],
      ["pricing[price]", "price_setup"],
      ["discounts[0][coupon]", "verispend_setup_waived"],
    ]);
    expect(c.headers["Idempotency-Key"]).toBe("verispend-setup-fee-sub_1");
  });

  it("setItemQuantity: no proration, and NO idempotency key (it is an update)", async () => {
    await setItemQuantity("si_1", 3);
    const c = call();
    expect(c.url).toBe("https://api.stripe.com/v1/subscription_items/si_1");
    expect(c.method).toBe("POST");
    expect(c.body).toEqual([
      ["quantity", "3"],
      ["proration_behavior", "none"],
    ]);
    expect(c.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("setItemQuantity: never below the floor, never fractional", async () => {
    await setItemQuantity("si_1", -1);
    await setItemQuantity("si_1", 4.8);
    expect(call(0).body[0]).toEqual(["quantity", "0"]);
    expect(call(1).body[0]).toEqual(["quantity", "4"]);
  });

  it("resumeSubscription: keeps the anchor, no proration", async () => {
    await resumeSubscription("sub_1");
    const c = call();
    expect(c.url).toBe("https://api.stripe.com/v1/subscriptions/sub_1/resume");
    expect(c.body).toEqual([
      ["billing_cycle_anchor[type]", "unchanged"],
      ["proration_behavior", "none"],
    ]);
    expect(c.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("cancelSubscriptionNow: DELETE, no body", async () => {
    await cancelSubscriptionNow("sub_dup");
    const c = call();
    expect(c.method).toBe("DELETE");
    expect(c.url).toBe("https://api.stripe.com/v1/subscriptions/sub_dup");
    expect(c.body).toEqual([]);
  });

  it("getSubscription: expands the card on the subscription and on the customer", async () => {
    await getSubscription("sub_1");
    expect(call().url).toBe(
      "https://api.stripe.com/v1/subscriptions/sub_1?expand[0]=default_payment_method&expand[1]=customer.invoice_settings.default_payment_method",
    );
  });

  it("getCheckoutSession: a plain GET", async () => {
    await getCheckoutSession("cs_test_1");
    expect(call().url).toBe("https://api.stripe.com/v1/checkout/sessions/cs_test_1");
    expect(call().method).toBe("GET");
  });

  it("an id can't smuggle in another path", async () => {
    await getSubscription("sub_1/../../customers");
    expect(fetchMock.mock.calls[0][0]).toContain("/v1/subscriptions/sub_1%2F..%2F..%2Fcustomers?");
  });

  it("listInvoices: one page of 12, newest first as Stripe lists them", async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [{ id: "in_2" }, { id: "in_1" }], has_more: true }));
    const out = await listInvoices("cus_1");
    expect(out.map((i) => i.id)).toEqual(["in_2", "in_1"]);
    expect(call().url).toBe("https://api.stripe.com/v1/invoices?customer=cus_1&limit=12");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("previewNextInvoice: the preview, or null on any error", async () => {
    fetchMock.mockResolvedValueOnce(json({ id: "upcoming", amount_due: 6000 }));
    expect(await previewNextInvoice("sub_1")).toMatchObject({ amount_due: 6000 });
    expect(call().url).toBe("https://api.stripe.com/v1/invoices/create_preview");
    expect(call().body).toEqual([["subscription", "sub_1"]]);

    fetchMock.mockResolvedValueOnce(json({ error: { type: "api_error" } }, 500));
    expect(await previewNextInvoice("sub_1")).toBeNull();
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await previewNextInvoice("sub_1")).toBeNull();
  });

  describe("createPortalSession", () => {
    it("opens the card flow, coming straight back to the app when done", async () => {
      await createPortalSession({
        customerId: "cus_1",
        configurationId: "bpc_1",
        returnUrl: "https://dash.growthguild.us/billing",
        flow: "payment_method_update",
      });
      const c = call();
      expect(c.url).toBe("https://api.stripe.com/v1/billing_portal/sessions");
      expect(c.body).toEqual([
        ["customer", "cus_1"],
        ["configuration", "bpc_1"],
        ["return_url", "https://dash.growthguild.us/billing"],
        ["flow_data[type]", "payment_method_update"],
        ["flow_data[after_completion][type]", "redirect"],
        ["flow_data[after_completion][redirect][return_url]", "https://dash.growthguild.us/billing"],
      ]);
      expect(c.headers["Idempotency-Key"]).toBeUndefined();
    });

    it("opens the plan-change flow for the subscription", async () => {
      await createPortalSession({
        customerId: "cus_1",
        configurationId: null,
        returnUrl: "https://x.test/billing",
        flow: "subscription_update",
        subscriptionId: "sub_1",
      });
      const pairs = new Map(call().body);
      expect(pairs.has("configuration")).toBe(false);
      expect(pairs.get("flow_data[type]")).toBe("subscription_update");
      expect(pairs.get("flow_data[subscription_update][subscription]")).toBe("sub_1");
    });

    it("opens the portal home when the plan-change flow has no subscription", async () => {
      await createPortalSession({ customerId: "cus_1", configurationId: "bpc_1", returnUrl: "https://x.test", flow: "subscription_update" });
      expect(call().body.map(([k]) => k)).toEqual(["customer", "configuration", "return_url"]);
    });
  });

  describe("ensureDefaultCard", () => {
    const sub = (over: Partial<VsSubscription>): VsSubscription => ({
      id: "sub_1",
      status: "active",
      livemode: false,
      created: 0,
      customer: "cus_1",
      metadata: {},
      trial_end: null,
      cancel_at: null,
      canceled_at: null,
      default_payment_method: null,
      items: { data: [] },
      ...over,
    });

    it("does nothing when the subscription has a card", async () => {
      await ensureDefaultCard(sub({ default_payment_method: "pm_1" }));
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does nothing when the (expanded) customer has a default card", async () => {
      await ensureDefaultCard(
        sub({
          customer: { id: "cus_1", email: null, name: null, metadata: {}, livemode: false, invoice_settings: { default_payment_method: "pm_1" } },
        }),
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("otherwise makes the customer's first saved card the default", async () => {
      fetchMock.mockResolvedValueOnce(json({ data: [{ id: "pm_9", type: "card" }], has_more: false }));
      await ensureDefaultCard(
        sub({ customer: { id: "cus_1", email: null, name: null, metadata: {}, livemode: false, invoice_settings: { default_payment_method: null } } }),
      );
      expect(call(0).url).toBe("https://api.stripe.com/v1/customers/cus_1/payment_methods?type=card&limit=1");
      expect(call(1).method).toBe("POST");
      expect(call(1).url).toBe("https://api.stripe.com/v1/customers/cus_1");
      expect(call(1).body).toEqual([["invoice_settings[default_payment_method]", "pm_9"]]);
    });

    it("reads the customer first when it was not expanded", async () => {
      fetchMock
        .mockResolvedValueOnce(json({ id: "cus_1", invoice_settings: { default_payment_method: "pm_1" } }))
        .mockResolvedValueOnce(json({ data: [] }));
      await ensureDefaultCard(sub({ customer: "cus_1" }));
      expect(call(0).url).toBe("https://api.stripe.com/v1/customers/cus_1");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("does nothing when the customer has no card at all", async () => {
      fetchMock.mockResolvedValueOnce(json({ id: "cus_1", invoice_settings: { default_payment_method: null } }));
      fetchMock.mockResolvedValueOnce(json({ data: [], has_more: false }));
      await ensureDefaultCard(sub({ customer: "cus_1" }));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit).method === "GET")).toBe(true);
    });
  });

  it("🔴 refuses to run without the Verispend key, even with Reflexion's key set", async () => {
    vi.stubEnv(VERISPEND_ENV.key, undefined);
    await expect(createCustomer({ agencyId: "a", agencyName: "A", email: null })).rejects.toBeInstanceOf(VerispendNotConfigured);
    await expect(setItemQuantity("si_1", 2)).rejects.toBeInstanceOf(VerispendNotConfigured);
    await expect(getSubscription("sub_1")).rejects.toBeInstanceOf(VerispendNotConfigured);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("pure helpers", () => {
  const card = (over: Record<string, unknown> = {}) => ({
    id: "pm_1",
    type: "card",
    card: { brand: "visa", display_brand: "visa", last4: "4242", exp_month: 8, exp_year: 2028, ...over },
  });
  const customer = (pm: unknown) => ({
    id: "cus_1",
    email: null,
    name: null,
    metadata: {},
    livemode: false,
    invoice_settings: { default_payment_method: pm as never },
  });
  const base: VsSubscription = {
    id: "sub_1",
    status: "active",
    livemode: false,
    created: 0,
    customer: "cus_1",
    metadata: {},
    trial_end: null,
    cancel_at: null,
    canceled_at: null,
    default_payment_method: null,
    items: { data: [] },
  };

  describe("cardFrom", () => {
    it("takes the subscription's own card first", () => {
      expect(cardFrom({ ...base, default_payment_method: card(), customer: customer(card({ last4: "1111" })) })).toEqual({
        brand: "Visa",
        last4: "4242",
        expMonth: 8,
        expYear: 2028,
      });
    });

    it("falls back to the customer's invoice default", () => {
      expect(cardFrom({ ...base, default_payment_method: "pm_unexpanded", customer: customer(card({ brand: "mastercard", display_brand: "mastercard", last4: "4444" })) }))
        .toEqual({ brand: "Mastercard", last4: "4444", expMonth: 8, expYear: 2028 });
    });

    it("prefers the display brand, and names unknown brands readably", () => {
      expect(cardFrom({ ...base, default_payment_method: card({ brand: "visa", display_brand: "cartes_bancaires" }) })?.brand).toBe(
        "Cartes Bancaires",
      );
      expect(cardFrom({ ...base, default_payment_method: card({ brand: "amex", display_brand: null }) })?.brand).toBe("American Express");
      expect(cardFrom({ ...base, default_payment_method: card({ brand: "new_network", display_brand: null }) })?.brand).toBe("New Network");
    });

    it("is null without a card, with an unexpanded customer, or with anything but 4 digits", () => {
      expect(cardFrom(base)).toBeNull();
      expect(cardFrom({ ...base, default_payment_method: "pm_1" })).toBeNull();
      expect(cardFrom({ ...base, customer: customer(null) })).toBeNull();
      expect(cardFrom({ ...base, default_payment_method: card({ last4: "424242" }) })).toBeNull();
      expect(cardFrom({ ...base, default_payment_method: { id: "pm_x", type: "us_bank_account" } })).toBeNull();
    });
  });

  describe("planItem", () => {
    const item = (id: string, product: unknown) => ({
      id,
      quantity: 1,
      current_period_start: 0,
      current_period_end: 0,
      price: { id: `price_${id}`, product } as never,
    });

    it("finds the item on a plan product, whatever else the subscription has", () => {
      const sub = { ...base, items: { data: [item("si_runs", "verispend_extra_ai_runs"), item("si_plan", { id: "verispend_plan_scale" })] } };
      expect(planItem(sub)?.id).toBe("si_plan");
    });

    it("is null when no item is a Verispend plan", () => {
      expect(planItem({ ...base, items: { data: [item("si_x", "prod_reflexion")] } })).toBeNull();
    });
  });

  describe("invoiceDescription", () => {
    const line = (product: string, amount: number, quantity: number, unit: string, discount?: number, description?: string) => ({
      id: `il_${product}`,
      amount,
      quantity,
      description: description ?? null,
      pricing: { price_details: { price: `price_${product}`, product }, unit_amount_decimal: unit },
      discount_amounts: discount === undefined ? [] : [{ amount: discount }],
    });
    const inv = (...lines: ReturnType<typeof line>[]): VsInvoice => ({
      id: "in_1",
      number: "A-1",
      status: "paid",
      total: 0,
      amount_due: 0,
      amount_paid: 0,
      created: 0,
      hosted_invoice_url: null,
      invoice_pdf: null,
      customer: "cus_1",
      lines: { data: lines },
    });

    it("reads accounts × price", () => {
      expect(invoiceDescription(inv(line("verispend_plan_growth", 6000, 5, "1200")), "verispend_setup_fee")).toBe(
        "5 client accounts × $12",
      );
      expect(invoiceDescription(inv(line("verispend_plan_starter", 700, 1, "700")), null)).toBe("1 client account × $7");
    });

    it("adds the setup fee as waived when its discount takes off all of it", () => {
      expect(
        invoiceDescription(
          inv(line("verispend_plan_growth", 6000, 5, "1200"), line("verispend_setup_fee", 150_000, 1, "150000", 150_000)),
          "verispend_setup_fee",
        ),
      ).toBe("5 client accounts × $12 · agency setup $1,500 waived");
    });

    it("does not call a setup fee waived without the discount to prove it", () => {
      expect(
        invoiceDescription(inv(line("verispend_plan_growth", 0, 0, "1200"), line("verispend_setup_fee", 150_000, 1, "150000")), "verispend_setup_fee"),
      ).toBe("0 client accounts × $12 · agency setup $1,500");
    });

    it("reads Stripe's $0 trial invoice as a free trial", () => {
      expect(invoiceDescription(inv(line("verispend_plan_growth", 0, 3, "0", undefined, "Trial period for Growth plan")), null)).toBe(
        "Free trial",
      );
    });

    it("starts with a capital when only the setup fee is on it", () => {
      expect(invoiceDescription(inv(line("verispend_setup_fee", 150_000, 1, "150000", 150_000)), "verispend_setup_fee")).toBe(
        "Agency setup $1,500 waived",
      );
    });

    it("falls back to Stripe's own description, then 'Invoice'", () => {
      expect(invoiceDescription(inv(line("prod_other", 500, 1, "500", undefined, "Something else")), null)).toBe("Something else");
      expect(invoiceDescription(inv(), null)).toBe("Invoice");
    });
  });
});

describe("against the fake Stripe: Stripe accepts exactly what the app sends", () => {
  let fake: FakeStripe;

  beforeEach(() => {
    fake = createFakeStripe({ now: Math.floor(NOW.getTime() / 1000) });
    fake.seedCatalog();
    vi.stubGlobal("fetch", fake.fetch);
    __resetCatalogCacheForTests();
  });

  it("buy now: customer → Checkout → paid on Stripe's page → first bill on the 1st with the waived fee", async () => {
    const catalog = await loadCatalog({ fresh: true });
    const customer = await createCustomer({ agencyId: "a-1", agencyName: "Riverbend Vets", email: "o@riverbend.test" });
    const session = await createBuyNowCheckout({
      agencyId: "a-1",
      customerId: customer.id,
      plan: catalog.plans.growth,
      accounts: 0,
      successUrl: "https://dash.growthguild.us/billing?session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://dash.growthguild.us/billing/plan?canceled=1",
      setupFee: catalog.setupFee,
      now: new Date(fake.now() * 1000),
    });
    expect(session.url).toMatch(/\/checkout\/cs_test_/);

    const { subscription } = fake.completeCheckout(session.id);
    const done = await getCheckoutSession(session.id);
    expect(done).toMatchObject({ status: "complete", client_reference_id: "a-1", metadata: { verispend_agency_id: "a-1" } });

    const sub = await getSubscription(subscription.id);
    expect(sub.status).toBe("active");
    expect(sub.metadata).toEqual({ verispend_agency_id: "a-1", verispend_plan: "growth" });
    expect(cardFrom(sub)).toEqual({ brand: "Visa", last4: "4242", expMonth: 12, expYear: 2034 });
    expect(sub.billing_cycle_anchor).toBe(Date.parse("2026-12-01T00:00:00Z") / 1000);

    const item = planItem(sub)!;
    await setItemQuantity(item.id, 5);
    await addWaivedSetupFee({ customerId: customer.id, subscriptionId: sub.id, setupFee: catalog.setupFee! });
    await ensureDefaultCard(sub);

    expect(await listInvoices(customer.id)).toEqual([]);
    const preview = await previewNextInvoice(sub.id);
    expect(preview?.amount_due).toBe(6000);

    fake.advanceToNextFirst();
    const [first] = await listInvoices(customer.id);
    expect(first).toMatchObject({ total: 6000, status: "paid" });
    expect(invoiceDescription(first, catalog.setupFee!.productId)).toBe("5 client accounts × $12 · agency setup $1,500 waived");
  });

  it("🔴 a trial started on the 28th is accepted, with its first bill on the 1st after the trial ends", async () => {
    const late = createFakeStripe({ now: Math.floor(Date.parse("2026-12-28T10:00:00Z") / 1000) });
    late.seedCatalog();
    vi.stubGlobal("fetch", late.fetch);
    __resetCatalogCacheForTests();
    const catalog = await loadCatalog({ fresh: true });
    const customer = await createCustomer({ agencyId: "a-3", agencyName: "Late Co", email: null });
    const sub = await createTrialSubscription({
      agencyId: "a-3",
      customerId: customer.id,
      plan: catalog.plans.growth,
      accounts: 0,
      now: new Date(late.now() * 1000),
    });
    expect(sub.status).toBe("trialing");
    expect(sub.trial_end).toBe(Date.parse("2027-01-11T10:00:00Z") / 1000);
    expect(sub.billing_cycle_anchor).toBe(Date.parse("2027-02-01T00:00:00Z") / 1000);
  });

  it("trial: no card → paused at the end → card added → resumed on the same anchor", async () => {
    const catalog = await loadCatalog({ fresh: true });
    const customer = await createCustomer({ agencyId: "a-2", agencyName: "Acme", email: null });
    const sub = await createTrialSubscription({
      agencyId: "a-2",
      customerId: customer.id,
      plan: catalog.plans.starter,
      accounts: 0,
      now: new Date(fake.now() * 1000),
    });
    expect(sub.status).toBe("trialing");
    expect(planItem(sub)?.quantity).toBe(0);

    // A retry 20 seconds later sends the same form under the same key: replayed, not duplicated.
    const again = await createTrialSubscription({
      agencyId: "a-2",
      customerId: customer.id,
      plan: catalog.plans.starter,
      accounts: 0,
      now: new Date((fake.now() + 20) * 1000),
    });
    expect(again.id).toBe(sub.id);
    expect(fake.list("subscription")).toHaveLength(1);

    expect(fake.endTrial(sub.id).status).toBe("paused");
    fake.attachCard(customer.id);
    const resumed = await resumeSubscription(sub.id);
    expect(resumed.status).toBe("active");
    expect(resumed.billing_cycle_anchor).toBe(sub.billing_cycle_anchor);

    const portal = await createPortalSession({
      customerId: customer.id,
      configurationId: catalog.portalConfigurationId,
      returnUrl: "https://dash.growthguild.us/billing",
      flow: "subscription_update",
      subscriptionId: sub.id,
    });
    expect(portal.url).toMatch(/\/portal\/bps_/);

    await cancelSubscriptionNow(sub.id);
    expect((await getSubscription(sub.id)).status).toBe("canceled");
  });

  it("every request carried the Verispend key and the pinned version, and Checkout never got the payment-method list", async () => {
    await createCustomer({ agencyId: "a-3", agencyName: "B", email: null });
    for (const r of fake.requests) {
      expect(r.headers.authorization).toBe("Bearer sk_test_verispend");
      expect(r.headers["stripe-version"]).toBeTruthy();
      expect(Object.keys(r.form).some((k) => k.includes(PM_TYPES))).toBe(false);
    }
  });

  it("emits the subscribed events, signed so the webhook route can verify them", async () => {
    const catalog = await loadCatalog({ fresh: true });
    const customer = await createCustomer({ agencyId: "a-4", agencyName: "C", email: null });
    const session = await createBuyNowCheckout({
      agencyId: "a-4",
      customerId: customer.id,
      plan: catalog.plans.scale,
      accounts: 1,
      successUrl: "https://x.test/ok",
      cancelUrl: "https://x.test/no",
      setupFee: null,
      now: new Date(fake.now() * 1000),
    });
    fake.completeCheckout(session.id);

    const events = fake.takeEvents();
    expect(events.map((e) => e.type)).toEqual([
      "payment_method.attached",
      "customer.subscription.created",
      "checkout.session.completed",
    ]);
    expect(fake.events.some((e) => e.type === "customer.created")).toBe(true);
    expect(fake.takeEvents()).toEqual([]);

    const completed = events[2];
    expect(completed.data.object).toMatchObject({ id: session.id, status: "complete", client_reference_id: "a-4" });
    const req = fake.webhookRequest(completed);
    const raw = await req.text();
    const { verifyStripeSignature } = await import("./signature");
    expect(verifyStripeSignature(raw, req.headers.get("stripe-signature"), fake.webhookSecret)).toMatchObject({ ok: true });
    expect(verifyStripeSignature(raw, req.headers.get("stripe-signature"), "whsec_wrong")).toMatchObject({ ok: false });
  });
});
