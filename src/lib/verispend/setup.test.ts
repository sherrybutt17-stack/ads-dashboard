import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STRIPE_API_VERSION, StripeApiError, stripeRequestWith } from "@/lib/stripe/client";
import { createFakeStripe, type FakeStripe } from "./__fake__/fake-stripe";
import { CatalogError, fetchCatalogWith } from "./catalog";
import { OTHER_PRODUCT_IDS, PLAN_LOOKUP_KEYS, VERISPEND_ENV, WEBHOOK_EVENTS } from "./config";
import {
  DEFAULT_APP_URL,
  DEFAULT_WEBHOOK_URL,
  SETUP_PRICES,
  SETUP_PRODUCTS,
  describeSetupError,
  envValueFromText,
  parseSetupArgs,
  resolveSetupKey,
  runSetup,
  setupCallConfig,
  type SetupFlags,
} from "./setup";

const KEY = "sk_test_setupkey_0123456789abcdef";
const cfg = { key: KEY };
const NOW = new Date("2026-11-30T15:00:00Z");
const deps = { now: () => NOW, sleep: async () => {}, nonce: "n1" };

function flags(over: Partial<SetupFlags> = {}): SetupFlags {
  const parsed = parseSetupArgs([]);
  if (!parsed.ok) throw new Error(parsed.error);
  return { ...parsed.flags, ...over };
}

let fake: FakeStripe;
let lines: string[];
const out = (line: string) => lines.push(line);
const printed = () => lines.join("\n");

async function run(over: Partial<SetupFlags> = {}, key = KEY) {
  lines = [];
  const result = await runSetup({ key }, flags(over), out, deps);
  return { result, text: printed() };
}

beforeEach(() => {
  fake = createFakeStripe({ now: Math.floor(NOW.getTime() / 1000) });
  vi.stubGlobal("fetch", fake.fetch);
  lines = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** The output must never carry the key, or anything key-shaped. */
function expectNoKey(text: string) {
  expect(text).not.toContain(KEY);
  expect(text).not.toContain("sk_test_");
  expect(text).not.toContain("sk_live_");
  expect(text).not.toContain("rk_");
}

describe("a dry run", () => {
  it("lists what it would make and sends no POST or DELETE", async () => {
    const { result, text } = await run();
    expect(result).toMatchObject({ ok: true, changes: 0, webhookSecretPrinted: false });
    expect(fake.writes()).toEqual([]);
    for (const p of SETUP_PRODUCTS) expect(text).toMatch(new RegExp(`would create +Product .*\\(${p.id}\\)`));
    for (const p of SETUP_PRICES) expect(text).toMatch(new RegExp(`would create .*\\(${p.lookupKey}\\)`));
    expect(text).toMatch(/would create +Meter "AI runs"/);
    expect(text).toMatch(/would create +Coupon "Setup fee waived"/);
    expect(text).toMatch(/would create +Customer portal settings/);
    expect(text).toMatch(new RegExp(`would create +Webhook endpoint ${DEFAULT_WEBHOOK_URL}`));
    expect(text).toContain("Nothing was changed. Run the same command with --yes");
    expect(text).toContain("Key: sandbox (test mode)");
    expectNoKey(text);
  });

  it("with --no-setup-fee, does not plan the setup price", async () => {
    const { text } = await run({ noSetupFee: true });
    expect(text).toMatch(/off +Agency setup fee.*--no-setup-fee/);
    expect(fake.writes()).toEqual([]);
  });
});

describe("--yes", () => {
  it("creates every object once, and prints the webhook secret once", async () => {
    const { result, text } = await run({ yes: true });
    expect(result.ok).toBe(true);
    expect(result.webhookSecretPrinted).toBe(true);

    for (const p of SETUP_PRODUCTS) {
      expect(fake.object(p.id), p.id).toMatchObject({ name: p.name, unit_label: p.unitLabel, metadata: p.metadata, active: true });
    }
    const prices = fake.list("price");
    for (const def of SETUP_PRICES) {
      const price = prices.find((x) => x.lookup_key === def.lookupKey);
      expect(price, def.lookupKey).toMatchObject({ unit_amount: def.unitAmount, currency: "usd", product: def.productId, active: true });
      expect(price!.type).toBe(def.recurring ? "recurring" : "one_time");
    }
    const [meter] = fake.list("billing.meter");
    expect(meter).toMatchObject({ event_name: "verispend_ai_run", default_aggregation: { formula: "sum" } });
    expect(prices.find((x) => x.lookup_key === "verispend_extra_ai_run")!.recurring).toMatchObject({
      usage_type: "metered",
      meter: meter.id,
    });

    // The app reads it all back the way it will in production.
    const catalog = await fetchCatalogWith(cfg, "test");
    expect(catalog.plans.starter.unitAmount).toBe(700);
    expect(catalog.plans.growth).toMatchObject({ unitAmount: 1200, aiRunsIncluded: 40, maxRunsPerAccount: 120 });
    expect(catalog.plans.scale.unitAmount).toBe(1800);
    expect(catalog.setupFee).toMatchObject({ amount: 150_000, productId: OTHER_PRODUCT_IDS.setupFee, couponId: "verispend_setup_waived" });
    expect(catalog.portalConfigurationId).toBeTruthy();

    const [portal] = fake.list("billing_portal.configuration");
    expect(portal.metadata).toEqual({ app: "verispend" });
    expect(portal.default_return_url).toBe(`${DEFAULT_APP_URL}/billing`);
    expect(portal.business_profile).toMatchObject({
      headline: "Growth Guild billing",
      privacy_policy_url: `${DEFAULT_APP_URL}/legal/privacy`,
      terms_of_service_url: `${DEFAULT_APP_URL}/legal/terms`,
    });
    expect(portal.features.subscription_update).toMatchObject({
      enabled: true,
      default_allowed_updates: ["price"],
      proration_behavior: "none",
      billing_cycle_anchor: "unchanged",
      trial_update_behavior: "continue_trial",
    });
    expect(portal.features.subscription_update.products).toHaveLength(3);
    expect(portal.features.subscription_cancel).toMatchObject({ enabled: true, mode: "at_period_end", proration_behavior: "none" });
    expect(portal.features.subscription_pause).toBeUndefined();

    const [endpoint] = fake.list("webhook_endpoint");
    expect(endpoint).toMatchObject({
      url: DEFAULT_WEBHOOK_URL,
      api_version: STRIPE_API_VERSION,
      metadata: { app: "verispend" },
      enabled_events: [...WEBHOOK_EVENTS],
    });

    expect(text.match(/Webhook signing secret/g)).toHaveLength(1);
    expect(text.match(/whsec_[a-z0-9]+/g)).toHaveLength(1);
    expect(text).toContain("Do not share it or paste it into a chat.");
    expect(text).toContain("Next steps:");
    expectNoKey(text);
  });

  it("puts an idempotency key on every create except the webhook endpoint, and none on updates", async () => {
    await run({ yes: true });
    for (const r of fake.writes()) {
      const isCreate = /^\/(products|prices|coupons|billing\/meters|billing_portal\/configurations)$/.test(r.path);
      if (isCreate) expect(r.idempotencyKey, r.path).toMatch(/^verispend-setup-[a-z_]+-.+-test-n1$/);
      else expect(r.idempotencyKey, r.path).toBeNull();
    }
    expect(fake.writes().find((r) => r.path === "/webhook_endpoints")?.idempotencyKey).toBeNull();
  });

  it("a second --yes creates nothing and prints no secret", async () => {
    await run({ yes: true });
    const before = fake.writes().length;
    const { result, text } = await run({ yes: true });
    expect(fake.writes()).toHaveLength(before);
    expect(result).toMatchObject({ ok: true, changes: 0, webhookSecretPrinted: false });
    expect(text).toContain("Everything is already set up. Nothing was changed.");
    expect(text).not.toContain("Webhook signing secret");
    expect(text).not.toMatch(/whsec_/);
    expect(text).toContain("Signing secret");
    expect(text).not.toMatch(/would (create|update)/);
    expect(fake.list("webhook_endpoint")).toHaveLength(1);
    expectNoKey(text);
  });

  it("a dry run after setup reports everything as existing", async () => {
    await run({ yes: true });
    const { text } = await run();
    expect(text).toContain("Everything is already set up.");
    expect(text).not.toMatch(/would |DIFFERS|CHECK/);
  });
});

describe("refusals before any call", () => {
  it("🔴 a live key without --live", async () => {
    const { result, text } = await run({ yes: true }, "rk_live_abcdef");
    expect(result.ok).toBe(false);
    expect(text).toBe("This is a LIVE key. Nothing was changed. Add --live to set up live mode.");
    expect(fake.requests).toEqual([]);
  });

  it("--simulate with a live key, even with --live", async () => {
    const { result, text } = await run({ simulate: true, live: true }, "sk_live_abcdef");
    expect(result.ok).toBe(false);
    expect(text).toContain("--simulate needs a sandbox (test mode) key");
    expect(fake.requests).toEqual([]);
  });

  it.each(["", "pk_test_x", "whsec_x"])("a key that is not a secret key (%j)", async (key) => {
    const { result } = await run({ yes: true }, key);
    expect(result.ok).toBe(false);
    expect(fake.requests).toEqual([]);
  });

  it("a key Stripe rejects is reported without echoing anything", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ error: { type: "invalid_request_error", message: `Invalid API Key provided: ${KEY}` } }), { status: 401 }),
    );
    const { result, text } = await run({ yes: true });
    expect(result.ok).toBe(false);
    expect(text).toContain("Stripe refused the key (HTTP 401)");
    expectNoKey(text);
  });
});

describe("--reprice", () => {
  beforeEach(() => {
    // Stripe holds Growth at $13; the script's table says $12.
    fake.seedCatalog({ amounts: { growth: 1300 } });
  });

  it("a dry run shows the difference", async () => {
    const { result, text } = await run();
    expect(result.differs).toBe(1);
    expect(text).toMatch(/DIFFERS +Growth price: .*\$13\.00 in Stripe, \$12\.00 in the script/);
    expect(text).toContain("Run with --yes --reprice to replace them.");
    expect(fake.writes()).toEqual([]);
  });

  it("--yes without --reprice changes nothing at all", async () => {
    const { result, text } = await run({ yes: true });
    expect(result.ok).toBe(false);
    expect(text).toContain("Nothing was changed: 1 price(s) differ");
    expect(fake.writes()).toEqual([]);
  });

  it("--yes --reprice moves the lookup key to a new price and archives the old one", async () => {
    const old = fake.list("price").find((p) => p.lookup_key === PLAN_LOOKUP_KEYS.growth)!;
    const { result } = await run({ yes: true, reprice: true });
    expect(result.ok).toBe(true);

    const create = fake.writes().find((r) => r.path === "/prices" && r.form.lookup_key === PLAN_LOOKUP_KEYS.growth)!;
    expect(create.form).toMatchObject({ transfer_lookup_key: "true", unit_amount: "1200", product: "verispend_plan_growth" });
    const archive = fake.writes().find((r) => r.path === `/prices/${old.id}`)!;
    expect(archive.form).toEqual({ active: "false" });

    const now = fake.object(old.id)!;
    expect(now).toMatchObject({ active: false, lookup_key: null });
    const catalog = await fetchCatalogWith(cfg, "test");
    expect(catalog.plans.growth.unitAmount).toBe(1200);
    expect(catalog.plans.growth.priceId).not.toBe(old.id);

    // The portal now offers the new price.
    const [portal] = fake.list("billing_portal.configuration");
    const growth = (portal.features.subscription_update.products as Array<{ product: string; prices: string[] }>).find(
      (p) => p.product === "verispend_plan_growth",
    )!;
    expect(growth.prices).toEqual([catalog.plans.growth.priceId]);
  });
});

describe("--no-setup-fee", () => {
  it("archives the setup price, which takes the waived line out of the app; running without it brings it back", async () => {
    await run({ yes: true });
    expect((await fetchCatalogWith(cfg, "test")).setupFee).not.toBeNull();

    const { text } = await run({ yes: true, noSetupFee: true });
    expect(text).toMatch(/archived +Agency setup fee/);
    expect((await fetchCatalogWith(cfg, "test")).setupFee).toBeNull();

    const again = await run({ yes: true });
    expect(again.text).toMatch(/updated +Agency setup fee/);
    expect((await fetchCatalogWith(cfg, "test")).setupFee).not.toBeNull();
    expect(fake.list("price").filter((p) => p.lookup_key === "verispend_setup_fee")).toHaveLength(1);
  });
});

describe("the webhook endpoint", () => {
  it("--new-webhook-secret replaces it and prints a new secret", async () => {
    const first = await run({ yes: true });
    const secret1 = first.text.match(/whsec_[a-z0-9]+/)![0];
    const second = await run({ yes: true, newWebhookSecret: true });
    const secret2 = second.text.match(/whsec_[a-z0-9]+/)![0];
    expect(secret2).not.toBe(secret1);
    expect(fake.list("webhook_endpoint")).toHaveLength(1);
    expect(fake.writes().some((r) => r.method === "DELETE" && r.path.startsWith("/webhook_endpoints/"))).toBe(true);
  });

  it("an existing Verispend endpoint at another address is moved, not duplicated, and no secret is printed", async () => {
    await run({ yes: true });
    const { text } = await run({ yes: true, webhookUrl: "https://staging.example.com/api/webhooks/stripe" });
    expect(fake.list("webhook_endpoint")).toHaveLength(1);
    expect(fake.list("webhook_endpoint")[0].url).toBe("https://staging.example.com/api/webhooks/stripe");
    expect(text).not.toContain("Webhook signing secret");
    expect(text).toContain("Signing secret → Reveal");
  });

  it("an endpoint without metadata.app=verispend is left alone", async () => {
    await stripeRequestWith(cfg, "POST", "/webhook_endpoints", { url: "https://reflexion.example/hook", enabled_events: ["invoice.paid"] });
    await run({ yes: true });
    const endpoints = fake.list("webhook_endpoint");
    expect(endpoints).toHaveLength(2);
    expect(endpoints.find((e) => e.url === "https://reflexion.example/hook")!.enabled_events).toEqual(["invoice.paid"]);
  });
});

describe("the coupon", () => {
  it("a wrong coupon is reported (coupons can't be edited), not changed", async () => {
    await run({ yes: true });
    await stripeRequestWith(cfg, "DELETE", "/coupons/verispend_setup_waived");
    await stripeRequestWith(cfg, "POST", "/coupons", { id: "verispend_setup_waived", percent_off: 50, duration: "once" });
    const writes = fake.writes().length;
    const { text } = await run({ yes: true });
    expect(text).toMatch(/CHECK +Coupon .*does not take off 100%.*not limited to the setup product/);
    expect(fake.writes()).toHaveLength(writes);
  });
});

describe("--simulate (against the fake: proves the run itself, not Stripe's answers)", () => {
  it("runs every check on a test clock and deletes what it made", async () => {
    await run({ yes: true });
    const writesBefore = fake.writes().length;
    const { result, text } = await run({ simulate: true });

    expect(result.ok).toBe(true);
    const labels = result.checks!.map((c) => c.label);
    for (const tag of ["(a)", "(b)", "(c)", "(d)", "(e)", "(f)"]) expect(labels.some((l) => l.startsWith(tag)), tag).toBe(true);
    expect(result.checks!.filter((c) => !c.ok)).toEqual([]);
    expect(text).toContain("All checks passed ✓");
    expect(text).toMatch(/first bill Feb 1, 2027/);
    expect(text).toContain("2 client accounts × $12 · agency setup $1,500 waived");

    // Cleaned up: the clock (and its customer), the Checkout customer, the sessions.
    expect(fake.list("test_helpers.test_clock")).toEqual([]);
    expect(fake.list("customer")).toEqual([]);
    expect(fake.list("checkout.session").every((s) => s.status === "expired")).toBe(true);

    // It never touched the catalog.
    const simWrites = fake.writes().slice(writesBefore);
    expect(simWrites.some((r) => /^\/(products|prices|coupons|billing_portal\/configurations|webhook_endpoints)/.test(r.path))).toBe(false);
    // And it never tagged anything with an agency id the app would act on.
    expect(simWrites.some((r) => Object.keys(r.form).some((k) => k.includes("verispend_agency_id")))).toBe(false);
    expectNoKey(text);
  });

  it("if Stripe refused quantity 0, it says so (✗ with the fix) and still cleans up", async () => {
    await run({ yes: true });
    // A Stripe that refuses 0 client accounts, on create and on update.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const body = req.method === "POST" ? await req.clone().text() : "";
      const path = new URL(req.url).pathname;
      const zero = /(^|&)(items%5B0%5D%5Bquantity%5D|quantity)=0(&|$)/.test(body);
      if (zero && (path === "/v1/subscriptions" || path.startsWith("/v1/subscription_items/"))) {
        return new Response(
          JSON.stringify({ error: { type: "invalid_request_error", code: "parameter_invalid_integer", message: "quantity must be ≥ 1" } }),
          { status: 400 },
        );
      }
      return fake.handle(req);
    });
    const { result, text } = await run({ simulate: true });
    expect(result.ok).toBe(false);
    const byLabel = new Map(result.checks!.map((c) => [c.label, c] as const));
    expect(byLabel.get("(a) A free trial started on the 28th, with the first bill more than a month later, is accepted")?.ok).toBe(true);
    expect(byLabel.get("(b) A trial for 0 client accounts is accepted")).toMatchObject({ ok: false });
    expect(byLabel.get("(b) Changing the client-account count to 0 is accepted")).toMatchObject({ ok: false });
    expect(text).toContain("Set MIN_BILLED_ACCOUNTS = 1.");
    expect(text).toContain("parameter_invalid_integer");
    expect(text).toContain('Stripe said: "quantity must be ≥ 1"');
    expect(text).toContain("2 check(s) failed ✗");
    expect(fake.list("test_helpers.test_clock")).toEqual([]);
  });

  it("before --yes, says to run --yes first", async () => {
    const { result, text } = await run({ simulate: true });
    expect(result.ok).toBe(false);
    expect(text).toContain("Run the script with --yes first");
    expect(fake.writes()).toEqual([]);
  });
});

describe("parseSetupArgs", () => {
  it("defaults to a dry run against the production addresses", () => {
    expect(parseSetupArgs([])).toEqual({
      ok: true,
      flags: {
        yes: false,
        reprice: false,
        noSetupFee: false,
        live: false,
        simulate: false,
        newWebhookSecret: false,
        webhookUrl: DEFAULT_WEBHOOK_URL,
        appUrl: DEFAULT_APP_URL,
        envPath: null,
      },
    });
    expect(DEFAULT_WEBHOOK_URL).toBe("https://dash.growthguild.us/api/webhooks/stripe");
  });

  it("reads every flag", () => {
    const parsed = parseSetupArgs([
      "--yes",
      "--reprice",
      "--no-setup-fee",
      "--live",
      "--new-webhook-secret",
      "--webhook-url=https://x.example.com/api/webhooks/stripe",
      "--app-url=https://x.example.com/",
      "--env=../other/.env",
    ]);
    expect(parsed).toEqual({
      ok: true,
      flags: {
        yes: true,
        reprice: true,
        noSetupFee: true,
        live: true,
        simulate: false,
        newWebhookSecret: true,
        webhookUrl: "https://x.example.com/api/webhooks/stripe",
        appUrl: "https://x.example.com",
        envPath: "../other/.env",
      },
    });
  });

  it.each([
    [["--yes", "--simulate"], "--simulate runs on its own"],
    [["--simulate", "--reprice"], "--simulate runs on its own"],
    [["--force"], "Unknown option: --force"],
    [["yes"], "Unknown option: yes"],
    [["--webhook-url=http://dash.growthguild.us/api/webhooks/stripe"], "must be an https://"],
    [["--app-url=ftp://x"], "must be an https://"],
  ])("refuses %j", (argv, message) => {
    const parsed = parseSetupArgs(argv as string[]);
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.error).toContain(message);
  });

  it("allows a localhost webhook for local runs", () => {
    expect(parseSetupArgs(["--webhook-url=http://localhost:3000/api/webhooks/stripe"]).ok).toBe(true);
  });
});

describe("reading the key from .env", () => {
  const FILE = [
    "# production settings",
    "DATABASE_URL=postgres://user:secret@db.example/prod?sslmode=require&x=1",
    "export VERISPEND_STRIPE_SECRET_KEY='sk_test_fromfile'",
    "OTHER=1",
    "",
  ].join("\n");

  it("handles export, quotes, comments and Windows line ends", () => {
    expect(envValueFromText(FILE, VERISPEND_ENV.key)).toBe("sk_test_fromfile");
    expect(envValueFromText('A="x y"\r\nB=plain # note\r\n', "A")).toBe("x y");
    expect(envValueFromText('A="x y"\r\nB=plain # note\r\n', "B")).toBe("plain");
    expect(envValueFromText("A=1\nA=2\n", "A")).toBe("2");
    expect(envValueFromText("A=\n", "A")).toBeNull();
    expect(envValueFromText("#A=1\n", "A")).toBeNull();
    expect(envValueFromText("AB=1\n", "A")).toBeNull();
  });

  it("takes the setup key over the app key, and only those two lines", () => {
    const found = resolveSetupKey({
      env: {},
      readFile: () => `${FILE}VERISPEND_STRIPE_SETUP_KEY="rk_test_setup"\n`,
    });
    expect(found).toEqual({ key: "rk_test_setup", from: VERISPEND_ENV.setupKey, inFile: true });
    expect(JSON.stringify(found)).not.toContain("postgres");
  });

  it("falls back to VERISPEND_STRIPE_SECRET_KEY in the file", () => {
    expect(resolveSetupKey({ env: {}, readFile: () => FILE })).toEqual({
      key: "sk_test_fromfile",
      from: VERISPEND_ENV.key,
      inFile: true,
    });
  });

  it("uses a key already in the environment and then does not read the file at all", () => {
    const readFile = vi.fn(() => FILE);
    expect(resolveSetupKey({ env: { secretKey: "sk_test_env" }, readFile })).toEqual({
      key: "sk_test_env",
      from: VERISPEND_ENV.key,
      inFile: false,
    });
    expect(resolveSetupKey({ env: { setupKey: "rk_test_env", secretKey: "sk_test_env" }, readFile })).toMatchObject({
      key: "rk_test_env",
    });
    expect(readFile).not.toHaveBeenCalled();
  });

  it("is null with no file or no key line", () => {
    expect(resolveSetupKey({ env: {}, readFile: () => null })).toBeNull();
    expect(resolveSetupKey({ env: { secretKey: "  " }, readFile: () => "DATABASE_URL=x\n" })).toBeNull();
  });
});

describe("setupCallConfig", () => {
  it("honours a local fake only with a test key", () => {
    expect(setupCallConfig("sk_test_x", "http://127.0.0.1:12111/v1")).toEqual({
      cfg: { key: "sk_test_x", baseUrl: "http://127.0.0.1:12111/v1" },
      ignoredApiBase: false,
    });
    expect(setupCallConfig("rk_live_x", "http://127.0.0.1:12111/v1")).toEqual({ cfg: { key: "rk_live_x" }, ignoredApiBase: true });
    expect(setupCallConfig("sk_test_x", "https://evil.example/v1")).toEqual({ cfg: { key: "sk_test_x" }, ignoredApiBase: true });
    expect(setupCallConfig("sk_test_x", undefined)).toEqual({ cfg: { key: "sk_test_x" }, ignoredApiBase: false });
  });
});

describe("describeSetupError", () => {
  it("shows Stripe's explanation, so a refusal can be fixed, with any key in it blanked out", () => {
    const err = new StripeApiError(400, "invalid_request_error", "parameter_invalid", `Invalid value ${KEY} for lookup_key`);
    const text = describeSetupError(err);
    expect(text).toBe(
      'Stripe refused a request: invalid_request_error (parameter_invalid), HTTP 400. Stripe said: "Invalid value [key hidden] for lookup_key"',
    );
    expectNoKey(text);
    const hook = describeSetupError(new StripeApiError(400, "invalid_request_error", undefined, "bad whsec_abcdef0123456789 here"));
    expect(hook).not.toContain("whsec_abcdef");
  });

  it("explains a refused key, a missing permission and a network failure in plain words", () => {
    expect(describeSetupError(new StripeApiError(401, "invalid_request_error", undefined, "x"))).toContain("refused the key");
    expect(describeSetupError(new StripeApiError(403, "invalid_request_error", "secret_key_required", "x"))).toContain("more permissions");
    expect(describeSetupError(new TypeError("fetch failed"))).toContain("Couldn't reach Stripe");
    expect(describeSetupError(new CatalogError("No active Stripe price"))).toBe("No active Stripe price");
  });
});

describe("🔴 the fake Stripe stays out of the product", () => {
  const SRC = resolve(__dirname, "..", "..");

  function walk(dir: string, acc: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry === "node_modules") continue;
        walk(full, acc);
      } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
        acc.push(full);
      }
    }
    return acc;
  }

  it("no app file imports it (only tests and scripts may)", () => {
    const offenders = walk(SRC)
      .filter((f) => !f.includes(`${join("verispend", "__fake__")}`))
      .filter((f) => /(from\s+|import\(\s*)["'][^"']*__fake__/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it("refuses to load in production", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    await expect(import("./__fake__/fake-stripe")).rejects.toThrow(/never load in production/);
  });

  it("replays an idempotent create, and refuses the same key with a different body, as Stripe does", async () => {
    fake.seedCatalog();
    const send = (name: string) =>
      fake.fetch("https://api.stripe.com/v1/customers", {
        method: "POST",
        headers: { Authorization: "Bearer sk_test_x", "Stripe-Version": STRIPE_API_VERSION, "Idempotency-Key": "k-1" },
        body: `name=${name}`,
      });
    const first = await send("Acme");
    const again = await send("Acme");
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect((await again.json()).id).toBe((await first.json()).id);
    const changed = await send("Other");
    expect(changed.status).toBe(400);
    expect((await changed.json()).error.type).toBe("idempotency_error");
    expect(fake.list("customer")).toHaveLength(1);
  });

  it("refuses live keys and requests without the pinned version", async () => {
    const live = await fake.fetch("https://api.stripe.com/v1/customers", {
      method: "POST",
      headers: { Authorization: "Bearer sk_live_x", "Stripe-Version": STRIPE_API_VERSION },
      body: "name=x",
    });
    expect(live.status).toBe(401);
    const unpinned = await fake.fetch("https://api.stripe.com/v1/customers", {
      method: "POST",
      headers: { Authorization: "Bearer sk_test_x" },
      body: "name=x",
    });
    expect(unpinned.status).toBe(400);
    await expect(fetchCatalogWith(cfg, "test")).rejects.toBeInstanceOf(CatalogError);
  });
});
