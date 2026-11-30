/**
 * Verispend billing: which Stripe key, which mode, and every fixed Stripe name.
 *
 * 🔴 Its own key, never `STRIPE_SECRET_KEY`. That variable is Reflexion's LIVE
 * restricted key (`@/lib/billing`); nothing here reads it. Note `stripeKeyMode()`
 * falls back to `STRIPE_SECRET_KEY` when given `undefined`, so every call below
 * passes a string (`""` when unset).
 *
 * No database and no "server-only": the setup script imports this under tsx.
 */
import { stripeKeyMode, type StripeCallConfig } from "@/lib/stripe/client";
import { VERISPEND_PLAN_IDS, type VerispendPlanId } from "./verispend-shared";

export const VERISPEND_ENV = {
  key: "VERISPEND_STRIPE_SECRET_KEY",
  setupKey: "VERISPEND_STRIPE_SETUP_KEY",
  webhookSecret: "VERISPEND_STRIPE_WEBHOOK_SECRET",
  apiBase: "VERISPEND_STRIPE_API_BASE",
} as const;

export const AGENCY_META = "verispend_agency_id";
export const PLAN_META = "verispend_plan";
export const APP_META = { app: "verispend" } as const;

export const PLAN_LOOKUP_KEYS: Record<VerispendPlanId, string> = {
  starter: "verispend_starter_monthly",
  growth: "verispend_growth_monthly",
  scale: "verispend_scale_monthly",
};

export const PLAN_PRODUCT_IDS: Record<VerispendPlanId, string> = {
  starter: "verispend_plan_starter",
  growth: "verispend_plan_growth",
  scale: "verispend_plan_scale",
};

export const OTHER_LOOKUP_KEYS = {
  extraAiRun: "verispend_extra_ai_run",
  runPack: "verispend_ai_run_pack_100",
  setupFee: "verispend_setup_fee",
} as const;

export const OTHER_PRODUCT_IDS = {
  extraAiRuns: "verispend_extra_ai_runs",
  runPack: "verispend_ai_run_pack",
  setupFee: "verispend_setup_fee",
} as const;

export const SETUP_WAIVER_COUPON = "verispend_setup_waived";
export const METER_EVENT_NAME = "verispend_ai_run";

/** Subscribed by the webhook endpoint. NOT invoice.created (finalization waits up to 72 h on it). */
export const WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "customer.subscription.trial_will_end",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.payment_action_required",
  "invoice.finalization_failed",
  "customer.updated",
  "payment_method.attached",
  "payment_method.detached",
] as const;

export type VerispendMode = "test" | "live";

export class VerispendNotConfigured extends Error {
  constructor(message = `${VERISPEND_ENV.key} is not set`) {
    super(message);
    this.name = "VerispendNotConfigured";
  }
}

function key(): string {
  return process.env[VERISPEND_ENV.key]?.trim() ?? "";
}

/** The mode of VERISPEND_STRIPE_SECRET_KEY. Never reads STRIPE_SECRET_KEY. */
export function verispendMode(): VerispendMode | null {
  return stripeKeyMode(key());
}

export function verispendConfigured(): boolean {
  return verispendMode() !== null;
}

export function verispendTestMode(): boolean {
  return verispendMode() === "test";
}

const LOCAL_API = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/v1$/;

/**
 * The key and base URL for every Verispend call. Throws VerispendNotConfigured
 * without a key. Honours VERISPEND_STRIPE_API_BASE only when the key is a test key
 * AND the URL is a local one (the fake Stripe for local tests).
 */
export function verispendCallConfig(): StripeCallConfig {
  const k = key();
  const mode = stripeKeyMode(k);
  if (!k || !mode) throw new VerispendNotConfigured();
  const base = process.env[VERISPEND_ENV.apiBase]?.trim();
  if (mode === "test" && base && LOCAL_API.test(base)) return { key: k, baseUrl: base };
  return { key: k };
}

/** The whsec_… secret, or null when unset or not whsec_-shaped. */
export function verispendWebhookSecret(): string | null {
  const s = process.env[VERISPEND_ENV.webhookSecret]?.trim() ?? "";
  return s.startsWith("whsec_") ? s : null;
}

/** Product id → plan; stable across repricing (lookup keys move, product ids don't). */
export function planForProductId(productId: string | null | undefined): VerispendPlanId | null {
  if (!productId) return null;
  return VERISPEND_PLAN_IDS.find((p) => PLAN_PRODUCT_IDS[p] === productId) ?? null;
}
