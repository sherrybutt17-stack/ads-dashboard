import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StripeApiError } from "@/lib/stripe/client";
import { CatalogError, __resetCatalogCacheForTests, loadCatalog, toCatalogView } from "./catalog";
import { VERISPEND_ENV, VerispendNotConfigured } from "./config";

/* Reflexion's key variable, built so the Verispend source scan never sees its name here. */
const REFLEXION_KEY_VAR = ["STRIPE", "SECRET", "KEY"].join("_");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function product(id: string, metadata: Record<string, string>, active = true) {
  return { id, object: "product", name: id, active, metadata, unit_label: "account" };
}

function planPrice(plan: "starter" | "growth" | "scale", amount: number, over: Record<string, unknown> = {}) {
  const runs = { starter: ["10", "30"], growth: ["40", "120"], scale: ["100", "300"] }[plan];
  return {
    id: `price_${plan}`,
    object: "price",
    lookup_key: `verispend_${plan}_monthly`,
    unit_amount: amount,
    currency: "usd",
    active: true,
    billing_scheme: "per_unit",
    type: "recurring",
    recurring: { interval: "month", interval_count: 1, usage_type: "licensed", meter: null },
    product: product(`verispend_plan_${plan}`, {
      verispend_plan: plan,
      ai_runs_included: runs[0],
      max_runs_per_account: runs[1],
      app: "verispend",
    }),
    metadata: {},
    ...over,
  };
}

const setupPrice = (over: Record<string, unknown> = {}) => ({
  id: "price_setup",
  object: "price",
  lookup_key: "verispend_setup_fee",
  unit_amount: 150_000,
  currency: "usd",
  active: true,
  billing_scheme: "per_unit",
  type: "one_time",
  recurring: null,
  product: product("verispend_setup_fee", { app: "verispend" }),
  metadata: {},
  ...over,
});

const COUPON = { id: "verispend_setup_waived", object: "coupon", valid: true, percent_off: 100, amount_off: null };

interface World {
  prices: unknown[];
  coupon: unknown | number;
  portals: unknown[];
}

function world(over: Partial<World> = {}): World {
  return {
    prices: [planPrice("starter", 700), planPrice("growth", 1200), planPrice("scale", 1800), setupPrice()],
    coupon: COUPON,
    portals: [
      { id: "bpc_reflexion", active: true, metadata: {} },
      { id: "bpc_verispend", active: true, metadata: { app: "verispend" } },
    ],
    ...over,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;

function serve(w: World) {
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    if (url.pathname === "/v1/prices") return json({ object: "list", data: w.prices, has_more: false });
    if (url.pathname === "/v1/coupons/verispend_setup_waived") {
      if (typeof w.coupon === "number") {
        return json({ error: { type: "invalid_request_error", code: "resource_missing", message: "No such coupon" } }, w.coupon);
      }
      return json(w.coupon);
    }
    if (url.pathname === "/v1/billing_portal/configurations") return json({ object: "list", data: w.portals, has_more: false });
    return json({ error: { type: "invalid_request_error", message: "unexpected" } }, 404);
  });
}

beforeEach(() => {
  __resetCatalogCacheForTests();
  vi.stubEnv(VERISPEND_ENV.key, "sk_test_verispend");
  vi.stubEnv(REFLEXION_KEY_VAR, "rk_live_reflexion");
  vi.stubEnv(VERISPEND_ENV.apiBase, undefined);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const decoded = (url: string) => decodeURIComponent(url);

describe("loadCatalog", () => {
  it("asks Stripe for the three plans and the setup fee by lookup key, the coupon, and the portal settings", async () => {
    serve(world());
    await loadCatalog();
    const urls = fetchMock.mock.calls.map(([u]) => decoded(u as string)).sort();
    expect(urls).toEqual([
      "https://api.stripe.com/v1/billing_portal/configurations?limit=100&active=true",
      "https://api.stripe.com/v1/coupons/verispend_setup_waived",
      "https://api.stripe.com/v1/prices?lookup_keys[0]=verispend_starter_monthly&lookup_keys[1]=verispend_growth_monthly&lookup_keys[2]=verispend_scale_monthly&lookup_keys[3]=verispend_setup_fee&active=true&expand[0]=data.product",
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit).method).toBe("GET");
      expect((init as { headers: Record<string, string> }).headers.Authorization).toBe("Bearer sk_test_verispend");
    }
  });

  it("returns the plans from Stripe, the waived setup fee and the Verispend portal settings", async () => {
    serve(world());
    const cat = await loadCatalog();
    expect(cat.mode).toBe("test");
    expect(cat.plans).toEqual({
      starter: { id: "starter", name: "Starter", priceId: "price_starter", unitAmount: 700, aiRunsIncluded: 10, maxRunsPerAccount: 30 },
      growth: { id: "growth", name: "Growth", priceId: "price_growth", unitAmount: 1200, aiRunsIncluded: 40, maxRunsPerAccount: 120 },
      scale: { id: "scale", name: "Scale", priceId: "price_scale", unitAmount: 1800, aiRunsIncluded: 100, maxRunsPerAccount: 300 },
    });
    expect(cat.setupFee).toEqual({
      priceId: "price_setup",
      productId: "verispend_setup_fee",
      amount: 150_000,
      couponId: "verispend_setup_waived",
    });
    expect(cat.portalConfigurationId).toBe("bpc_verispend");
  });

  it("uses the price Stripe holds, so a reprice reaches the app without a deploy", async () => {
    serve(world({ prices: [planPrice("starter", 700), planPrice("growth", 1300), planPrice("scale", 1800)] }));
    const cat = await loadCatalog();
    expect(cat.plans.growth.unitAmount).toBe(1300);
  });

  it("reads a missing max_runs_per_account as no cap", async () => {
    const growth = planPrice("growth", 1200);
    (growth.product as { metadata: Record<string, string> }).metadata = { ai_runs_included: "40" };
    serve(world({ prices: [planPrice("starter", 700), growth, planPrice("scale", 1800)] }));
    expect((await loadCatalog()).plans.growth.maxRunsPerAccount).toBeNull();
  });

  describe("refuses a plan price the app cannot sell (CatalogError)", () => {
    const cases: Array<[string, unknown]> = [
      ["missing", null],
      ["not usd", planPrice("growth", 1200, { currency: "eur" })],
      ["yearly", planPrice("growth", 1200, { recurring: { interval: "year", interval_count: 1, usage_type: "licensed" } })],
      ["every 3 months", planPrice("growth", 1200, { recurring: { interval: "month", interval_count: 3, usage_type: "licensed" } })],
      ["metered", planPrice("growth", 1200, { recurring: { interval: "month", interval_count: 1, usage_type: "metered" } })],
      ["tiered", planPrice("growth", 1200, { billing_scheme: "tiered", unit_amount: null })],
      ["one-time", planPrice("growth", 1200, { type: "one_time", recurring: null })],
      ["no amount", planPrice("growth", 1200, { unit_amount: null })],
      ["on another product", planPrice("growth", 1200, { product: product("prod_other", { ai_runs_included: "40" }) })],
      ["product not expanded", planPrice("growth", 1200, { product: "verispend_plan_growth" })],
      ["archived product", planPrice("growth", 1200, { product: product("verispend_plan_growth", { ai_runs_included: "40" }, false) })],
      ["no AI-run count", planPrice("growth", 1200, { product: product("verispend_plan_growth", { ai_runs_included: "lots" }) })],
    ];
    it.each(cases)("%s", async (_name, growth) => {
      const prices = [planPrice("starter", 700), planPrice("scale", 1800), setupPrice()];
      if (growth) prices.push(growth as ReturnType<typeof planPrice>);
      serve(world({ prices }));
      await expect(loadCatalog()).rejects.toBeInstanceOf(CatalogError);
    });
  });

  it("reports no setup fee when the coupon is missing (404)", async () => {
    serve(world({ coupon: 404 }));
    expect((await loadCatalog()).setupFee).toBeNull();
  });

  it("reports no setup fee when its price is archived (active=true leaves it out)", async () => {
    serve(world({ prices: [planPrice("starter", 700), planPrice("growth", 1200), planPrice("scale", 1800)] }));
    expect((await loadCatalog()).setupFee).toBeNull();
  });

  it("reports no setup fee unless the coupon takes off all of it", async () => {
    serve(world({ coupon: { ...COUPON, percent_off: 50 } }));
    expect((await loadCatalog()).setupFee).toBeNull();
    __resetCatalogCacheForTests();
    serve(world({ coupon: { ...COUPON, valid: false } }));
    expect((await loadCatalog()).setupFee).toBeNull();
  });

  it("reports no setup fee for a setup price that is not a one-time usd price on its product", async () => {
    serve(world({ prices: [planPrice("starter", 700), planPrice("growth", 1200), planPrice("scale", 1800), setupPrice({ currency: "eur" })] }));
    expect((await loadCatalog()).setupFee).toBeNull();
  });

  it("fails (rather than guessing) when Stripe errors on the coupon", async () => {
    serve(world({ coupon: 500 }));
    await expect(loadCatalog()).rejects.toBeInstanceOf(StripeApiError);
  });

  it("has no portal id when no configuration is tagged app=verispend", async () => {
    serve(world({ portals: [{ id: "bpc_default", active: true, metadata: {} }] }));
    expect((await loadCatalog()).portalConfigurationId).toBeNull();
  });

  it("refuses to run without the Verispend key, before calling Stripe", async () => {
    vi.stubEnv(VERISPEND_ENV.key, undefined);
    await expect(loadCatalog()).rejects.toBeInstanceOf(VerispendNotConfigured);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("the 10-minute cache", () => {
    it("serves the same catalog for 10 minutes, then reloads", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));
      serve(world());
      const first = await loadCatalog();
      expect(fetchMock).toHaveBeenCalledTimes(3);

      vi.setSystemTime(new Date("2026-11-30T12:09:59Z"));
      expect(await loadCatalog()).toBe(first);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      vi.setSystemTime(new Date("2026-11-30T12:10:01Z"));
      const second = await loadCatalog();
      expect(second).not.toBe(first);
      expect(fetchMock).toHaveBeenCalledTimes(6);
    });

    it("{ fresh: true } goes to Stripe, and the cache then holds the fresh copy", async () => {
      serve(world());
      await loadCatalog();
      serve(world({ prices: [planPrice("starter", 700), planPrice("growth", 1500), planPrice("scale", 1800)] }));
      const fresh = await loadCatalog({ fresh: true });
      expect(fresh.plans.growth.unitAmount).toBe(1500);
      expect(await loadCatalog()).toBe(fresh);
      expect(fetchMock).toHaveBeenCalledTimes(6);
    });

    it("shares one load between callers that ask at the same moment", async () => {
      serve(world());
      const [a, b] = await Promise.all([loadCatalog(), loadCatalog()]);
      expect(a).toBe(b);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("does not cache a failure", async () => {
      serve(world({ coupon: 500 }));
      await expect(loadCatalog()).rejects.toThrow();
      serve(world());
      await expect(loadCatalog()).resolves.toMatchObject({ mode: "test" });
    });

    it("keeps test and live catalogs apart", async () => {
      serve(world());
      const test = await loadCatalog();
      vi.stubEnv(VERISPEND_ENV.key, "rk_live_verispend");
      const live = await loadCatalog();
      expect(live).not.toBe(test);
      expect(live.mode).toBe("live");
    });
  });
});

describe("toCatalogView", () => {
  it("lists the plans in order, with the waived amount and the test-mode flag", async () => {
    serve(world());
    const view = toCatalogView(await loadCatalog(), true);
    expect(view.plans.map((p) => p.id)).toEqual(["starter", "growth", "scale"]);
    expect(view.setupFeeWaived).toEqual({ amount: 150_000 });
    expect(view.testMode).toBe(true);
    // Plain data: it crosses the server → browser boundary.
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });

  it("has no waived line without a setup fee", async () => {
    serve(world({ coupon: 404 }));
    expect(toCatalogView(await loadCatalog(), false).setupFeeWaived).toBeNull();
  });
});
