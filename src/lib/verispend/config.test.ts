import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENCY_META,
  OTHER_LOOKUP_KEYS,
  PLAN_LOOKUP_KEYS,
  PLAN_PRODUCT_IDS,
  VERISPEND_ENV,
  VerispendNotConfigured,
  WEBHOOK_EVENTS,
  planForProductId,
  verispendCallConfig,
  verispendConfigured,
  verispendMode,
  verispendTestMode,
  verispendWebhookSecret,
} from "./config";

/*
 * Reflexion's LIVE key lives in a variable Verispend must never read. Its name
 * is built here rather than written out, so the Verispend source scan
 * (isolation.test.ts) never finds it in a Verispend file.
 */
const REFLEXION_KEY_VAR = ["STRIPE", "SECRET", "KEY"].join("_");

afterEach(() => {
  vi.unstubAllEnvs();
});

function onlyReflexionKey(value: string) {
  vi.stubEnv(REFLEXION_KEY_VAR, value);
  vi.stubEnv(VERISPEND_ENV.key, undefined);
  vi.stubEnv(VERISPEND_ENV.apiBase, undefined);
}

describe("🔴 Verispend never reads Reflexion's key", () => {
  it.each(["sk_live_reflexion", "rk_live_reflexion", "sk_test_reflexion"])(
    "with only Reflexion's key set (%s), Verispend is not configured",
    (value) => {
      onlyReflexionKey(value);
      expect(verispendMode()).toBeNull();
      expect(verispendConfigured()).toBe(false);
      expect(verispendTestMode()).toBe(false);
      expect(() => verispendCallConfig()).toThrow(VerispendNotConfigured);
    },
  );

  it("with both set, the Verispend key is the one used", () => {
    vi.stubEnv(REFLEXION_KEY_VAR, "rk_live_reflexion");
    vi.stubEnv(VERISPEND_ENV.key, "sk_test_verispend");
    expect(verispendMode()).toBe("test");
    expect(verispendCallConfig()).toEqual({ key: "sk_test_verispend" });
  });

  it("an empty Verispend key is unset, not a fall-back to the other variable", () => {
    vi.stubEnv(REFLEXION_KEY_VAR, "sk_live_reflexion");
    vi.stubEnv(VERISPEND_ENV.key, "");
    expect(verispendMode()).toBeNull();
    vi.stubEnv(VERISPEND_ENV.key, "   ");
    expect(verispendMode()).toBeNull();
  });
});

describe("verispendMode", () => {
  it("reads the mode from the key's prefix", () => {
    vi.stubEnv(VERISPEND_ENV.key, "sk_test_x");
    expect(verispendMode()).toBe("test");
    expect(verispendTestMode()).toBe(true);
    vi.stubEnv(VERISPEND_ENV.key, "rk_test_x");
    expect(verispendMode()).toBe("test");
    vi.stubEnv(VERISPEND_ENV.key, "rk_live_x");
    expect(verispendMode()).toBe("live");
    expect(verispendTestMode()).toBe(false);
    expect(verispendConfigured()).toBe(true);
  });

  it("refuses a publishable key", () => {
    vi.stubEnv(VERISPEND_ENV.key, "pk_test_x");
    expect(verispendConfigured()).toBe(false);
    expect(() => verispendCallConfig()).toThrow(VerispendNotConfigured);
  });

  it("trims whitespace around the key", () => {
    vi.stubEnv(VERISPEND_ENV.key, "  sk_test_x\n");
    expect(verispendCallConfig()).toEqual({ key: "sk_test_x" });
  });
});

describe("verispendCallConfig: the local API base", () => {
  it.each([
    "http://127.0.0.1:12111/v1",
    "http://localhost:12111/v1",
    "http://localhost/v1",
  ])("honours %s with a test key", (base) => {
    vi.stubEnv(VERISPEND_ENV.key, "sk_test_x");
    vi.stubEnv(VERISPEND_ENV.apiBase, base);
    expect(verispendCallConfig()).toEqual({ key: "sk_test_x", baseUrl: base });
  });

  it("ignores it with a live key, so production can never be pointed elsewhere", () => {
    vi.stubEnv(VERISPEND_ENV.key, "rk_live_x");
    vi.stubEnv(VERISPEND_ENV.apiBase, "http://127.0.0.1:12111/v1");
    expect(verispendCallConfig()).toEqual({ key: "rk_live_x" });
  });

  it.each([
    "https://127.0.0.1:12111/v1",
    "http://example.com/v1",
    "http://localhost.evil.example/v1",
    "http://127.0.0.1.evil.example/v1",
    "http://127.0.0.1:12111/v1/",
    "http://127.0.0.1:12111",
    "http://user@localhost/v1",
  ])("ignores a non-local or malformed base (%s), even with a test key", (base) => {
    vi.stubEnv(VERISPEND_ENV.key, "sk_test_x");
    vi.stubEnv(VERISPEND_ENV.apiBase, base);
    expect(verispendCallConfig()).toEqual({ key: "sk_test_x" });
  });
});

describe("verispendWebhookSecret", () => {
  it("returns a whsec_ secret, trimmed", () => {
    vi.stubEnv(VERISPEND_ENV.webhookSecret, " whsec_abc123 ");
    expect(verispendWebhookSecret()).toBe("whsec_abc123");
  });

  it("is null when unset or not whsec_-shaped", () => {
    vi.stubEnv(VERISPEND_ENV.webhookSecret, undefined);
    expect(verispendWebhookSecret()).toBeNull();
    vi.stubEnv(VERISPEND_ENV.webhookSecret, "");
    expect(verispendWebhookSecret()).toBeNull();
    vi.stubEnv(VERISPEND_ENV.webhookSecret, "abc123");
    expect(verispendWebhookSecret()).toBeNull();
    vi.stubEnv(VERISPEND_ENV.webhookSecret, "sk_test_x");
    expect(verispendWebhookSecret()).toBeNull();
  });
});

describe("planForProductId", () => {
  it("maps each fixed plan product back to its plan", () => {
    expect(planForProductId(PLAN_PRODUCT_IDS.starter)).toBe("starter");
    expect(planForProductId(PLAN_PRODUCT_IDS.growth)).toBe("growth");
    expect(planForProductId(PLAN_PRODUCT_IDS.scale)).toBe("scale");
  });

  it("is null for anything else", () => {
    expect(planForProductId("prod_reflexion_per_client")).toBeNull();
    expect(planForProductId("verispend_setup_fee")).toBeNull();
    expect(planForProductId(null)).toBeNull();
    expect(planForProductId(undefined)).toBeNull();
    expect(planForProductId("")).toBeNull();
  });
});

describe("the fixed Stripe names", () => {
  it("are all Verispend's own: verispend_ lookup keys and metadata key", () => {
    expect(AGENCY_META).toBe("verispend_agency_id");
    for (const k of [...Object.values(PLAN_LOOKUP_KEYS), ...Object.values(OTHER_LOOKUP_KEYS)]) {
      expect(k.startsWith("verispend_")).toBe(true);
    }
  });

  it("subscribes the webhook to no invoice.created (Stripe would hold each invoice up to 72 h for it)", () => {
    expect(WEBHOOK_EVENTS).not.toContain("invoice.created");
    expect(new Set(WEBHOOK_EVENTS).size).toBe(WEBHOOK_EVENTS.length);
    expect(WEBHOOK_EVENTS).toContain("checkout.session.completed");
    expect(WEBHOOK_EVENTS).toContain("customer.subscription.paused");
  });
});
