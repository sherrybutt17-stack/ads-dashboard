/**
 * Verispend billing: the Stripe objects the app needs, made idempotently.
 *
 * `scripts/verispend-stripe-setup.ts` is a thin CLI over this file, so all of
 * it runs in tests against the fake Stripe. Every value lives in the table
 * below; change one there and re-run (an amount needs `--yes --reprice`).
 *
 * Every step finds before it creates (fixed product ids, lookup keys, the
 * meter's event name, `metadata.app = verispend` on the portal settings and
 * the webhook endpoint), so a second `--yes` changes nothing. A dry run (no
 * `--yes`) sends GETs only.
 *
 * Never printed: the API key, or anything else from .env. A refused request
 * shows Stripe's own explanation, which names the parameter and never the key.
 * The webhook signing secret is printed ONCE, when the endpoint is created.
 *
 * No database and no "server-only": this runs under tsx.
 */
import { randomBytes } from "node:crypto";
import {
  STRIPE_API_VERSION,
  StripeApiError,
  stripeKeyMode,
  stripeListWith,
  stripeRequestWith,
  type StripeCallConfig,
  type StripeParams,
} from "@/lib/stripe/client";
import { buyNowCheckoutParams, invoiceDescription, planItem, trialSubscriptionParams } from "./billing-ops";
import { CatalogError, fetchCatalogWith, type VerispendCatalog } from "./catalog";
import {
  APP_META,
  METER_EVENT_NAME,
  OTHER_LOOKUP_KEYS,
  OTHER_PRODUCT_IDS,
  PLAN_LOOKUP_KEYS,
  PLAN_META,
  PLAN_PRODUCT_IDS,
  planForProductId,
  SETUP_WAIVER_COUPON,
  VERISPEND_ENV,
  WEBHOOK_EVENTS,
  type VerispendMode,
} from "./config";
import type {
  VsCheckoutSession,
  VsCustomer,
  VsInvoice,
  VsPaymentMethod,
  VsPrice,
  VsProduct,
  VsSubscription,
} from "./stripe";
import { firstBillAfterTrial, formatDay, formatUsd, VERISPEND_PLAN_IDS, type VerispendPlanId } from "./verispend-shared";
import { PRODUCT_NAME } from "@/lib/brand";

/* ------------------------------------------------------------------ *
 * The table: every Stripe object Verispend billing uses
 * ------------------------------------------------------------------ */

export const DEFAULT_WEBHOOK_URL = "https://dash.growthguild.us/api/webhooks/stripe";
export const DEFAULT_APP_URL = "https://dash.growthguild.us";

export interface ProductDef {
  id: string;
  /** Shown on Checkout and invoices. Brand-neutral on purpose. */
  name: string;
  unitLabel: string | null;
  metadata: Record<string, string>;
}

export const SETUP_PRODUCTS: readonly ProductDef[] = [
  {
    id: PLAN_PRODUCT_IDS.starter,
    name: "Starter plan",
    unitLabel: "account",
    metadata: { [PLAN_META]: "starter", ai_runs_included: "10", max_runs_per_account: "30", ...APP_META },
  },
  {
    id: PLAN_PRODUCT_IDS.growth,
    name: "Growth plan",
    unitLabel: "account",
    metadata: { [PLAN_META]: "growth", ai_runs_included: "40", max_runs_per_account: "120", ...APP_META },
  },
  {
    id: PLAN_PRODUCT_IDS.scale,
    name: "Scale plan",
    unitLabel: "account",
    metadata: { [PLAN_META]: "scale", ai_runs_included: "100", max_runs_per_account: "300", ...APP_META },
  },
  { id: OTHER_PRODUCT_IDS.extraAiRuns, name: "Extra AI runs", unitLabel: "run", metadata: { ...APP_META } },
  { id: OTHER_PRODUCT_IDS.runPack, name: "AI run pack (100 runs)", unitLabel: null, metadata: { runs: "100", ...APP_META } },
  { id: OTHER_PRODUCT_IDS.setupFee, name: "Agency setup", unitLabel: null, metadata: { ...APP_META } },
];

export type PriceKey = VerispendPlanId | "extraAiRun" | "runPack" | "setupFee";

export interface PriceDef {
  key: PriceKey;
  /** For the script's output: "Growth price". */
  label: string;
  lookupKey: string;
  productId: string;
  /** Cents. */
  unitAmount: number;
  /** null = one-time. Recurring prices are monthly. */
  recurring: { usageType: "licensed" | "metered" } | null;
}

export const SETUP_PRICES: readonly PriceDef[] = [
  { key: "starter", label: "Starter price", lookupKey: PLAN_LOOKUP_KEYS.starter, productId: PLAN_PRODUCT_IDS.starter, unitAmount: 700, recurring: { usageType: "licensed" } },
  { key: "growth", label: "Growth price", lookupKey: PLAN_LOOKUP_KEYS.growth, productId: PLAN_PRODUCT_IDS.growth, unitAmount: 1200, recurring: { usageType: "licensed" } },
  { key: "scale", label: "Scale price", lookupKey: PLAN_LOOKUP_KEYS.scale, productId: PLAN_PRODUCT_IDS.scale, unitAmount: 1800, recurring: { usageType: "licensed" } },
  // Created but not used in phase 1: a metered item would block the portal's plan change.
  { key: "extraAiRun", label: "Extra AI run price", lookupKey: OTHER_LOOKUP_KEYS.extraAiRun, productId: OTHER_PRODUCT_IDS.extraAiRuns, unitAmount: 25, recurring: { usageType: "metered" } },
  { key: "runPack", label: "AI run pack price", lookupKey: OTHER_LOOKUP_KEYS.runPack, productId: OTHER_PRODUCT_IDS.runPack, unitAmount: 2000, recurring: null },
  { key: "setupFee", label: "Agency setup fee", lookupKey: OTHER_LOOKUP_KEYS.setupFee, productId: OTHER_PRODUCT_IDS.setupFee, unitAmount: 150_000, recurring: null },
];

export const SETUP_COUPON = {
  id: SETUP_WAIVER_COUPON,
  name: "Setup fee waived",
  percentOff: 100,
  duration: "once",
  productId: OTHER_PRODUCT_IDS.setupFee,
} as const;

export const SETUP_METER = {
  eventName: METER_EVENT_NAME,
  displayName: "AI runs",
  formula: "sum",
  customerKey: "stripe_customer_id",
  valueKey: "value",
} as const;

export const SETUP_PORTAL = { headline: `${PRODUCT_NAME} billing` } as const;

/** The simulation's customers. Never a real address. */
const SIMULATION_EMAIL = "billing-simulation@example.com";
/** Simulation objects never carry `verispend_agency_id`, so the app's webhook ignores them. */
const SIM_META = { verispend_simulation: "1" };

/* ------------------------------------------------------------------ *
 * Command line
 * ------------------------------------------------------------------ */

export interface SetupFlags {
  yes: boolean;
  reprice: boolean;
  noSetupFee: boolean;
  live: boolean;
  simulate: boolean;
  newWebhookSecret: boolean;
  webhookUrl: string;
  appUrl: string;
  /** `--env=<path>`: where the key is read from. null = the default ads-dashboard/.env. */
  envPath: string | null;
}

export const SETUP_USAGE = [
  "Usage: npx tsx --tsconfig tsconfig.json scripts/verispend-stripe-setup.ts [flags]",
  "  (no flag)             dry run: lists what exists and what would change, changes nothing",
  "  --yes                 creates or updates what is missing (prints the webhook secret once)",
  "  --reprice             with --yes: replaces a price whose amount changed (the old one is archived)",
  "  --no-setup-fee        with --yes: archives the setup-fee price (the app stops showing it)",
  "  --new-webhook-secret  with --yes: replaces the webhook endpoint, printing a new secret",
  "  --simulate            sandbox only: checks Stripe's behaviour on a test clock, then deletes it all",
  "  --live                needed to run with a live key",
  `  --webhook-url=<url>   default ${DEFAULT_WEBHOOK_URL}`,
  `  --app-url=<url>       default ${DEFAULT_APP_URL}`,
  "  --env=<path>          the .env file to read the key from (default: ../ads-dashboard/.env)",
].join("\n");

const LOCAL_URL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/;

export function parseSetupArgs(argv: readonly string[]): { ok: true; flags: SetupFlags } | { ok: false; error: string } {
  const flags: SetupFlags = {
    yes: false,
    reprice: false,
    noSetupFee: false,
    live: false,
    simulate: false,
    newWebhookSecret: false,
    webhookUrl: DEFAULT_WEBHOOK_URL,
    appUrl: DEFAULT_APP_URL,
    envPath: null,
  };
  const switches: Record<string, keyof SetupFlags> = {
    "--yes": "yes",
    "--reprice": "reprice",
    "--no-setup-fee": "noSetupFee",
    "--live": "live",
    "--simulate": "simulate",
    "--new-webhook-secret": "newWebhookSecret",
  };
  for (const arg of argv) {
    const [name, ...rest] = arg.split("=");
    const value = rest.join("=");
    if (switches[arg]) {
      (flags as unknown as Record<string, boolean>)[switches[arg]] = true;
    } else if (name === "--webhook-url" && value) {
      if (!/^https:\/\/[^\s/]+\.[^\s/]+\//.test(value) && !LOCAL_URL.test(value)) {
        return { ok: false, error: `--webhook-url must be an https:// address (got "${value}").` };
      }
      flags.webhookUrl = value;
    } else if (name === "--app-url" && value) {
      if (!/^https:\/\/[^\s/]+\.[^\s/]+/.test(value) && !LOCAL_URL.test(value)) {
        return { ok: false, error: `--app-url must be an https:// address (got "${value}").` };
      }
      flags.appUrl = value.replace(/\/+$/, "");
    } else if (name === "--env" && value) {
      flags.envPath = value;
    } else {
      return { ok: false, error: `Unknown option: ${arg}` };
    }
  }
  if (flags.simulate && (flags.yes || flags.reprice || flags.noSetupFee || flags.newWebhookSecret)) {
    return { ok: false, error: "--simulate runs on its own. Run with --yes first, then with --simulate." };
  }
  return { ok: true, flags };
}

/**
 * One variable from a .env file's text, or null. Handles `export `, single
 * and double quotes, comments and Windows line ends. The last line wins.
 */
export function envValueFromText(text: string, name: string): string | null {
  let found: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m || m[1] !== name) continue;
    let value = m[2];
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      const end = value.indexOf(quote, 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    found = value;
  }
  return found ? found : null;
}

/**
 * The key for the setup script: VERISPEND_STRIPE_SETUP_KEY, else
 * VERISPEND_STRIPE_SECRET_KEY. A key already in the environment wins, and
 * then the file is not read at all. From the file, only these two lines are
 * ever looked at.
 */
export function resolveSetupKey(input: {
  env: { setupKey?: string | null; secretKey?: string | null };
  readFile: () => string | null;
}): { key: string; from: string; inFile: boolean } | null {
  const clean = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null);
  const envSetup = clean(input.env.setupKey);
  if (envSetup) return { key: envSetup, from: VERISPEND_ENV.setupKey, inFile: false };
  const envSecret = clean(input.env.secretKey);
  if (envSecret) return { key: envSecret, from: VERISPEND_ENV.key, inFile: false };
  const text = input.readFile();
  if (!text) return null;
  const fileSetup = envValueFromText(text, VERISPEND_ENV.setupKey);
  if (fileSetup) return { key: fileSetup, from: VERISPEND_ENV.setupKey, inFile: true };
  const fileSecret = envValueFromText(text, VERISPEND_ENV.key);
  if (fileSecret) return { key: fileSecret, from: VERISPEND_ENV.key, inFile: true };
  return null;
}

const LOCAL_API = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/v1$/;

/** The call config: the local fake's address is honoured only for a test key (as in config.ts). */
export function setupCallConfig(key: string, apiBase?: string | null): { cfg: StripeCallConfig; ignoredApiBase: boolean } {
  const base = apiBase?.trim();
  if (!base) return { cfg: { key }, ignoredApiBase: false };
  if (stripeKeyMode(key) === "test" && LOCAL_API.test(base)) return { cfg: { key, baseUrl: base }, ignoredApiBase: false };
  return { cfg: { key }, ignoredApiBase: true };
}

/**
 * A one-line description of a failure. For a refused request it includes
 * Stripe's own explanation (shortened): it names the parameter at fault, which
 * is what a person needs to fix it, and Stripe never puts the key in it.
 */
export function describeSetupError(err: unknown): string {
  if (err instanceof StripeApiError) {
    if (err.status === 401) return "Stripe refused the key (HTTP 401). Check the key in ads-dashboard/.env.";
    if (err.status === 403) {
      return `Stripe says this key may not do that (HTTP 403${err.code ? `, ${err.code}` : ""}). A restricted key needs more permissions for the setup.`;
    }
    const clean = (err.message ?? "")
      .replace(/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9_]+/g, "[key hidden]")
      .replace(/\bwhsec_[A-Za-z0-9_]+/g, "[secret hidden]")
      .replace(/\s+/g, " ")
      .slice(0, 300);
    const said = clean ? ` Stripe said: "${clean}"` : "";
    return `Stripe refused a request: ${err.type ?? "error"}${err.code ? ` (${err.code})` : ""}, HTTP ${err.status}.${said}`;
  }
  if (err instanceof CatalogError || err instanceof SetupStop) return err.message;
  if (err instanceof Error && ["TypeError", "TimeoutError", "AbortError"].includes(err.name)) {
    return "Couldn't reach Stripe (no connection, or it timed out). Check the internet connection and try again.";
  }
  return err instanceof Error ? `Unexpected error: ${err.message}` : "Unexpected error.";
}

/** A stop with a plain-English reason. */
export class SetupStop extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupStop";
  }
}

/* ------------------------------------------------------------------ *
 * The run
 * ------------------------------------------------------------------ */

export interface SetupResult {
  ok: boolean;
  /** Creates, updates and archives made (0 on a dry run). */
  changes: number;
  /** Prices that differ from the table and were not repriced. */
  differs: number;
  webhookSecretPrinted: boolean;
  checks?: Array<{ label: string; ok: boolean; note?: string }>;
}

export interface SetupDeps {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Mixed into idempotency keys; random per run by default. */
  nonce?: string;
}

interface VsMeter {
  id: string;
  event_name: string;
  status: string;
}
interface VsCoupon {
  id: string;
  valid: boolean;
  percent_off: number | null;
  amount_off: number | null;
  duration: string;
  applies_to?: { products: string[] } | null;
}
interface VsPortalConfiguration {
  id: string;
  active: boolean;
  metadata: Record<string, string> | null;
  default_return_url: string | null;
  business_profile: { headline: string | null; privacy_policy_url: string | null; terms_of_service_url: string | null } | null;
  features: Record<string, Record<string, unknown> | undefined> | null;
}
interface VsWebhookEndpoint {
  id: string;
  url: string;
  enabled_events: string[];
  api_version: string | null;
  status: string;
  metadata: Record<string, string> | null;
  secret?: string;
}

type Status = "exists" | "would create" | "would update" | "would archive" | "DIFFERS" | "CHECK" | "off";

interface Step {
  label: string;
  status: Status;
  detail?: string;
  /** A DIFFERS that stops `--yes` (a price without `--reprice`). */
  blocks?: boolean;
  apply?: () => Promise<string>;
}

type Req = <T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  params?: StripeParams,
  opts?: { idempotencyKey?: string },
) => Promise<T>;

const money = (cents: number) => formatUsd(cents, { cents: true });

function priceText(def: PriceDef): string {
  if (def.recurring?.usageType === "metered") return `${money(def.unitAmount)} per run, billed monthly`;
  if (def.recurring) return `${money(def.unitAmount)} per client account a month`;
  return `${money(def.unitAmount)} once`;
}

/**
 * Dry run by default; `flags.yes` makes the changes. Never throws: a failure
 * is printed (safely) and returned as `ok: false`.
 */
export async function runSetup(
  cfg: StripeCallConfig,
  flags: SetupFlags,
  out: (line: string) => void,
  deps: SetupDeps = {},
): Promise<SetupResult> {
  const result: SetupResult = { ok: false, changes: 0, differs: 0, webhookSecretPrinted: false };
  const mode = stripeKeyMode(cfg.key || "");
  if (!mode) {
    out("That is not a Stripe secret or restricted key. Nothing was changed.");
    return result;
  }
  if (mode === "live" && !flags.live) {
    out("This is a LIVE key. Nothing was changed. Add --live to set up live mode.");
    return result;
  }
  if (flags.simulate && mode !== "test") {
    out("--simulate needs a sandbox (test mode) key: it makes and deletes test objects. Nothing was changed.");
    return result;
  }

  out(`Key: ${mode === "test" ? "sandbox (test mode)" : "LIVE"}`);
  if (cfg.baseUrl) out(`Stripe: the local fake at ${cfg.baseUrl}`);

  const req: Req = (method, path, params, opts) => stripeRequestWith(cfg, method, path, params, opts);
  const nonce = deps.nonce ?? randomBytes(4).toString("hex");

  try {
    if (flags.simulate) return await simulate(cfg, req, flags, out, deps, result);
    return await setUp(cfg, req, mode, flags, out, nonce, result);
  } catch (err) {
    out(`✗ ${describeSetupError(err)}`);
    out("The run stopped there. Everything before it is in place; running it again picks up where it stopped.");
    result.ok = false;
    return result;
  }
}

async function getOrNull<T>(req: Req, path: string, params?: StripeParams): Promise<T | null> {
  try {
    return await req<T>("GET", path, params);
  } catch (err) {
    if (err instanceof StripeApiError && err.status === 404) return null;
    throw err;
  }
}

async function setUp(
  cfg: StripeCallConfig,
  req: Req,
  mode: VerispendMode,
  flags: SetupFlags,
  out: (line: string) => void,
  nonce: string,
  result: SetupResult,
): Promise<SetupResult> {
  /*
   * Idempotency keys go on creates, made unique per run. A fixed key would be
   * replayed by Stripe for 24 hours: after `--reprice` or after an object was
   * deleted and re-made, the replay would hand back the OLD object (and, for
   * the webhook endpoint, an old secret). Every step finds before it creates,
   * so a re-run never makes a duplicate anyway.
   */
  const key = (object: string, id: string) => `verispend-setup-${object}-${id}-${mode}-${nonce}`;
  const ctx = {
    priceIds: new Map<string, string>(),
    meterId: null as string | null,
  };
  const steps: Step[] = [];
  const list = <T extends { id: string }>(path: string, params?: StripeParams) => stripeListWith<T>(cfg, path, params);

  /* 1. Products, by fixed id. */
  for (const def of SETUP_PRODUCTS) {
    const label = `Product "${def.name}" (${def.id})`;
    const found = await getOrNull<VsProduct>(req, `/products/${def.id}`);
    if (!found) {
      steps.push({
        label,
        status: "would create",
        apply: async () => {
          await req(
            "POST",
            "/products",
            { id: def.id, name: def.name, unit_label: def.unitLabel ?? undefined, metadata: def.metadata },
            { idempotencyKey: key("product", def.id) },
          );
          return "created";
        },
      });
      continue;
    }
    const diffs: string[] = [];
    if (found.name !== def.name) diffs.push(`name "${found.name}" → "${def.name}"`);
    if ((found.unit_label ?? null) !== def.unitLabel) diffs.push("unit label");
    if (found.active === false) diffs.push("archived → active");
    const meta = Object.entries(def.metadata)
      .filter(([k, v]) => found.metadata?.[k] !== v)
      .map(([k]) => k);
    if (meta.length) diffs.push(`metadata ${meta.join(", ")}`);
    if (diffs.length === 0) {
      steps.push({ label, status: "exists" });
    } else {
      steps.push({
        label,
        status: "would update",
        detail: diffs.join("; "),
        apply: async () => {
          await req("POST", `/products/${def.id}`, {
            name: def.name,
            unit_label: def.unitLabel ?? "",
            active: true,
            metadata: def.metadata,
          });
          return "updated";
        },
      });
    }
  }

  /* 2. The meter (the metered price needs its id), by event name. */
  const meters = await list<VsMeter>("/billing/meters");
  const meter = meters.find((m) => m.event_name === SETUP_METER.eventName);
  const meterLabel = `Meter "${SETUP_METER.displayName}" (event ${SETUP_METER.eventName})`;
  if (!meter) {
    steps.push({
      label: meterLabel,
      status: "would create",
      apply: async () => {
        const made = await req<VsMeter>(
          "POST",
          "/billing/meters",
          {
            display_name: SETUP_METER.displayName,
            event_name: SETUP_METER.eventName,
            default_aggregation: { formula: SETUP_METER.formula },
            customer_mapping: { type: "by_id", event_payload_key: SETUP_METER.customerKey },
            value_settings: { event_payload_key: SETUP_METER.valueKey },
          },
          { idempotencyKey: key("meter", SETUP_METER.eventName) },
        );
        ctx.meterId = made.id;
        return "created";
      },
    });
  } else {
    ctx.meterId = meter.id;
    if (meter.status === "active") {
      steps.push({ label: meterLabel, status: "exists" });
    } else {
      steps.push({
        label: meterLabel,
        status: "would update",
        detail: "inactive → active",
        apply: async () => {
          await req("POST", `/billing/meters/${meter.id}/reactivate`);
          return "updated";
        },
      });
    }
  }

  /* 3. Prices, by lookup key (archived ones included, so one can be switched back on). */
  const priceList = await req<{ data: VsPrice[] }>("GET", "/prices", {
    lookup_keys: SETUP_PRICES.map((d) => d.lookupKey),
    limit: 100,
  });
  const byKey = new Map<string, VsPrice>();
  for (const p of priceList.data ?? []) if (p.lookup_key) byKey.set(p.lookup_key, p);
  let planPricesChange = false;

  const createPrice = async (def: PriceDef, transfer: boolean) => {
    const metered = def.recurring?.usageType === "metered";
    if (metered && !ctx.meterId) throw new SetupStop("The meter has to exist before the metered price.");
    const made = await req<VsPrice>(
      "POST",
      "/prices",
      {
        currency: "usd",
        unit_amount: def.unitAmount,
        product: def.productId,
        billing_scheme: "per_unit",
        recurring: def.recurring
          ? {
              interval: "month",
              interval_count: 1,
              usage_type: def.recurring.usageType,
              meter: metered ? (ctx.meterId as string) : undefined,
            }
          : undefined,
        lookup_key: def.lookupKey,
        transfer_lookup_key: transfer ? true : undefined,
        nickname: `${def.label}: ${priceText(def)}`,
        metadata: { ...APP_META },
      },
      { idempotencyKey: key("price", `${def.lookupKey}-${def.unitAmount}`) },
    );
    ctx.priceIds.set(def.lookupKey, made.id);
    return made;
  };

  for (const def of SETUP_PRICES) {
    const holder = byKey.get(def.lookupKey);
    const label = `${def.label}: ${priceText(def)} (${def.lookupKey})`;
    const isPlan = (VERISPEND_PLAN_IDS as readonly string[]).includes(def.key);

    if (def.key === "setupFee" && flags.noSetupFee) {
      if (holder && holder.active) {
        steps.push({
          label,
          status: "would archive",
          detail: "--no-setup-fee: the app stops showing the waived setup fee within 10 minutes",
          apply: async () => {
            await req("POST", `/prices/${holder.id}`, { active: false });
            return "archived";
          },
        });
      } else {
        steps.push({ label, status: "off", detail: "--no-setup-fee" });
      }
      continue;
    }

    if (!holder) {
      if (isPlan) planPricesChange = true;
      steps.push({
        label,
        status: "would create",
        apply: async () => {
          await createPrice(def, false);
          return "created";
        },
      });
      continue;
    }

    const diffs = priceDiffs(holder, def, ctx.meterId);
    if (diffs.length === 0) {
      ctx.priceIds.set(def.lookupKey, holder.id);
      if (holder.active) {
        steps.push({ label, status: "exists" });
      } else {
        steps.push({
          label,
          status: "would update",
          detail: "archived → active",
          apply: async () => {
            await req("POST", `/prices/${holder.id}`, { active: true });
            return "updated";
          },
        });
      }
      continue;
    }

    if (flags.reprice) {
      if (isPlan) planPricesChange = true;
      steps.push({
        label,
        status: "would update",
        detail: `reprice (${diffs.join("; ")}): a new price takes the lookup key, ${holder.id} is archived. Existing subscriptions stay on the old price until moved`,
        apply: async () => {
          await createPrice(def, true);
          if (holder.active) await req("POST", `/prices/${holder.id}`, { active: false });
          return "repriced";
        },
      });
    } else {
      ctx.priceIds.set(def.lookupKey, holder.id);
      steps.push({ label, status: "DIFFERS", detail: diffs.join("; "), blocks: true });
    }
  }

  /* 4. The 100% setup-fee coupon, by fixed id. Coupons can't be edited, so a wrong one is reported. */
  const couponLabel = `Coupon "${SETUP_COUPON.name}" (${SETUP_COUPON.id})`;
  const coupon = await getOrNull<VsCoupon>(req, `/coupons/${SETUP_COUPON.id}`, { expand: ["applies_to"] });
  if (!coupon) {
    steps.push({
      label: couponLabel,
      status: "would create",
      apply: async () => {
        await req(
          "POST",
          "/coupons",
          {
            id: SETUP_COUPON.id,
            name: SETUP_COUPON.name,
            percent_off: SETUP_COUPON.percentOff,
            duration: SETUP_COUPON.duration,
            applies_to: { products: [SETUP_COUPON.productId] },
            metadata: { ...APP_META },
          },
          { idempotencyKey: key("coupon", SETUP_COUPON.id) },
        );
        return "created";
      },
    });
  } else {
    const problems: string[] = [];
    if (coupon.percent_off !== SETUP_COUPON.percentOff) problems.push("does not take off 100%");
    if (coupon.duration !== SETUP_COUPON.duration) problems.push(`duration is ${coupon.duration}, not once`);
    if (coupon.valid === false) problems.push("is no longer valid");
    const products = coupon.applies_to?.products ?? [];
    if (products.length !== 1 || products[0] !== SETUP_COUPON.productId) problems.push("is not limited to the setup product");
    steps.push(
      problems.length
        ? {
            label: couponLabel,
            status: "CHECK",
            detail: `${problems.join("; ")}. A coupon can't be edited: delete it in Stripe (Product catalog → Coupons), then run this again`,
          }
        : { label: couponLabel, status: "exists" },
    );
  }

  /* 5. Customer portal settings, found by metadata.app = verispend. */
  const portalLabel = `Customer portal settings ("${SETUP_PORTAL.headline}")`;
  const portals = await list<VsPortalConfiguration>("/billing_portal/configurations", { active: true });
  const portal = portals.find((c) => c.metadata?.app === APP_META.app);
  const portalParams = (): StripeParams => {
    const planPrices = VERISPEND_PLAN_IDS.map((id) => {
      const priceId = ctx.priceIds.get(PLAN_LOOKUP_KEYS[id]);
      if (!priceId) throw new SetupStop(`The ${id} price is missing, so the portal can't list it.`);
      return { product: PLAN_PRODUCT_IDS[id], prices: [priceId] };
    });
    return {
      business_profile: {
        headline: SETUP_PORTAL.headline,
        privacy_policy_url: `${flags.appUrl}/legal/privacy`,
        terms_of_service_url: `${flags.appUrl}/legal/terms`,
      },
      default_return_url: `${flags.appUrl}/billing`,
      features: {
        customer_update: { enabled: true, allowed_updates: ["email", "name", "address", "tax_id"] },
        invoice_history: { enabled: true },
        payment_method_update: { enabled: true },
        subscription_cancel: { enabled: true, mode: "at_period_end", proration_behavior: "none" },
        subscription_update: {
          enabled: true,
          // Never quantity: the app owns the client-account count.
          default_allowed_updates: ["price"],
          products: planPrices,
          proration_behavior: "none",
          billing_cycle_anchor: "unchanged",
          trial_update_behavior: "continue_trial",
        },
      },
      metadata: { ...APP_META },
    };
  };
  if (!portal) {
    steps.push({
      label: portalLabel,
      status: "would create",
      apply: async () => {
        await req("POST", "/billing_portal/configurations", portalParams(), {
          idempotencyKey: key("portal", APP_META.app),
        });
        return "created";
      },
    });
  } else {
    const planPricesKnown = VERISPEND_PLAN_IDS.every((id) => ctx.priceIds.has(PLAN_LOOKUP_KEYS[id]));
    const diffs = planPricesChange || !planPricesKnown ? ["plan prices"] : portalDiffs(portal, portalParams());
    steps.push(
      diffs.length
        ? {
            label: portalLabel,
            status: "would update",
            detail: diffs.join(", "),
            apply: async () => {
              await req("POST", `/billing_portal/configurations/${portal.id}`, portalParams());
              return "updated";
            },
          }
        : { label: portalLabel, status: "exists" },
    );
  }

  /* 6. The webhook endpoint, found by metadata.app = verispend. */
  const endpoints = await list<VsWebhookEndpoint>("/webhook_endpoints");
  const ours = endpoints.filter((e) => e.metadata?.app === APP_META.app);
  const webhookLabel = `Webhook endpoint ${flags.webhookUrl}`;
  let endpointExisted = false;
  const createEndpoint = async () => {
    // No idempotency key: after --new-webhook-secret a replay would hand back the deleted endpoint's secret.
    const made = await req<VsWebhookEndpoint>("POST", "/webhook_endpoints", {
      url: flags.webhookUrl,
      enabled_events: [...WEBHOOK_EVENTS],
      api_version: STRIPE_API_VERSION,
      description: "Verispend billing (dashboard)",
      metadata: { ...APP_META },
    });
    if (made.secret) {
      out("");
      out("Webhook signing secret (copy it into Vercel as VERISPEND_STRIPE_WEBHOOK_SECRET):");
      out(`  ${made.secret}`);
      out("Do not share it or paste it into a chat. Anyone who has it can send fake billing events.");
      out("");
      result.webhookSecretPrinted = true;
    }
  };
  if (ours.length && flags.newWebhookSecret) {
    endpointExisted = true;
    steps.push({
      label: webhookLabel,
      status: "would update",
      detail: "--new-webhook-secret: the endpoint is deleted and made again, and a NEW signing secret is printed",
      apply: async () => {
        for (const e of ours) await req("DELETE", `/webhook_endpoints/${e.id}`);
        await createEndpoint();
        return "replaced";
      },
    });
  } else if (!ours.length) {
    steps.push({
      label: webhookLabel,
      status: "would create",
      detail: `${WEBHOOK_EVENTS.length} events; its signing secret is printed once`,
      apply: async () => {
        await createEndpoint();
        return "created";
      },
    });
  } else {
    endpointExisted = true;
    const endpoint = ours.find((e) => e.url === flags.webhookUrl) ?? ours[0];
    const diffs: string[] = [];
    if (endpoint.url !== flags.webhookUrl) diffs.push(`address ${endpoint.url} → ${flags.webhookUrl}`);
    const have = new Set(endpoint.enabled_events ?? []);
    if (have.size !== WEBHOOK_EVENTS.length || WEBHOOK_EVENTS.some((e) => !have.has(e))) diffs.push("event list");
    if (endpoint.status === "disabled") diffs.push("disabled → enabled");
    const secretNote =
      "its signing secret can't be shown again here: reveal it in Stripe (Developers → Webhooks → this endpoint → Signing secret), or use --yes --new-webhook-secret to make a new one";
    steps.push(
      diffs.length
        ? {
            label: webhookLabel,
            status: "would update",
            detail: `${diffs.join("; ")}. ${secretNote}`,
            apply: async () => {
              await req("POST", `/webhook_endpoints/${endpoint.id}`, {
                url: flags.webhookUrl,
                enabled_events: [...WEBHOOK_EVENTS],
                disabled: false,
              });
              return "updated";
            },
          }
        : { label: webhookLabel, status: "exists", detail: secretNote },
    );
    if (endpoint.api_version && endpoint.api_version !== STRIPE_API_VERSION) {
      steps.push({
        label: webhookLabel,
        status: "CHECK",
        detail: `it sends events in API version ${endpoint.api_version}, not ${STRIPE_API_VERSION}. Run with --yes --new-webhook-secret to make it again`,
      });
    }
    if (ours.length > 1) {
      steps.push({
        label: webhookLabel,
        status: "CHECK",
        detail: `${ours.length} Verispend endpoints exist; one is enough. Run with --yes --new-webhook-secret to keep a single one`,
      });
    }
  }

  /* Report. */
  out("");
  out(flags.yes ? "Checked in Stripe:" : "Dry run (nothing is changed):");
  for (const s of steps) out(`  ${s.status.padEnd(13)} ${s.label}${s.detail ? ` — ${s.detail}` : ""}`);
  const blockers = steps.filter((s) => s.blocks);
  result.differs = blockers.length;
  const todo = steps.filter((s) => s.apply);

  if (!flags.yes) {
    out("");
    if (blockers.length) {
      out(`${blockers.length} price(s) in Stripe differ from the script's table. Run with --yes --reprice to replace them.`);
    }
    out(
      todo.length
        ? "Nothing was changed. Run the same command with --yes to make the changes above."
        : blockers.length
          ? "Nothing was changed."
          : "Everything is already set up. Nothing was changed.",
    );
    result.ok = true;
    return result;
  }

  if (blockers.length) {
    out("");
    out(
      `Nothing was changed: ${blockers.length} price(s) differ from the script's table. ` +
        "To replace them, run with --yes --reprice. To keep Stripe's prices, change the table instead.",
    );
    return result;
  }

  out("");
  if (todo.length === 0) {
    out("Everything is already set up. Nothing was changed.");
  } else {
    out("Making the changes:");
    for (const s of todo) {
      try {
        const did = await s.apply!();
        result.changes += 1;
        out(`  ✓ ${did.padEnd(10)} ${s.label}`);
      } catch (err) {
        out(`  ✗ ${s.label}: ${describeSetupError(err)}`);
        out("The run stopped there. Everything before it is in place; running it again picks up where it stopped.");
        return result;
      }
    }
  }

  result.ok = true;
  const host = (() => {
    try {
      return new URL(flags.webhookUrl).host;
    } catch {
      return flags.webhookUrl;
    }
  })();
  out("");
  out("Next steps:");
  let n = 1;
  if (result.webhookSecretPrinted) {
    out(`  ${n++}. Copy the webhook signing secret above into Vercel as VERISPEND_STRIPE_WEBHOOK_SECRET (tick Production) and save.`);
  } else if (endpointExisted) {
    out(
      `  ${n++}. If Vercel doesn't have VERISPEND_STRIPE_WEBHOOK_SECRET yet: in Stripe open Developers → Webhooks → the ${host} endpoint → Signing secret → Reveal, and copy it into Vercel as VERISPEND_STRIPE_WEBHOOK_SECRET (tick Production).`,
    );
  }
  out(`  ${n++}. Add VERISPEND_STRIPE_SECRET_KEY to Vercel (tick Production), with the same ${mode === "test" ? "test-mode" : "live"} key.`);
  out(`  ${n++}. Run the 0038 migration.`);
  out(`  ${n++}. Push.`);
  if (mode === "test") out("  Before pushing, run this again with --simulate: every check should end in ✓.");
  return result;
}

function priceDiffs(price: VsPrice, def: PriceDef, meterId: string | null): string[] {
  const diffs: string[] = [];
  if (price.unit_amount !== def.unitAmount) {
    diffs.push(
      `${price.unit_amount === null ? "no amount" : money(price.unit_amount)} in Stripe, ${money(def.unitAmount)} in the script`,
    );
  }
  if (price.currency !== "usd") diffs.push(`currency ${price.currency}, not usd`);
  const productId = typeof price.product === "string" ? price.product : price.product?.id;
  if (productId !== def.productId) diffs.push(`on product ${productId}, not ${def.productId}`);
  if (price.billing_scheme && price.billing_scheme !== "per_unit") diffs.push(`${price.billing_scheme}, not per_unit`);
  if (def.recurring) {
    const r = price.recurring;
    if (price.type !== "recurring" || !r) {
      diffs.push("one-time, not monthly");
    } else {
      if (r.interval !== "month" || r.interval_count !== 1) diffs.push(`every ${r.interval_count} ${r.interval}, not monthly`);
      if (r.usage_type !== def.recurring.usageType) diffs.push(`${r.usage_type}, not ${def.recurring.usageType}`);
      if (def.recurring.usageType === "metered" && (r.meter ?? null) !== meterId) diffs.push("not on the AI-runs meter");
    }
  } else if (price.type !== "one_time") {
    diffs.push("recurring, not one-time");
  }
  return diffs;
}

/** What differs between the portal settings in Stripe and the ones wanted. Fields Stripe doesn't return are not compared. */
function portalDiffs(have: VsPortalConfiguration, want: StripeParams): string[] {
  const diffs: string[] = [];
  const w = want as {
    business_profile: Record<string, string>;
    default_return_url: string;
    features: Record<string, Record<string, unknown>>;
  };
  const bp = have.business_profile ?? { headline: null, privacy_policy_url: null, terms_of_service_url: null };
  for (const k of ["headline", "privacy_policy_url", "terms_of_service_url"] as const) {
    if ((bp[k] ?? null) !== w.business_profile[k]) diffs.push(`business_profile.${k}`);
  }
  if ((have.default_return_url ?? null) !== w.default_return_url) diffs.push("default_return_url");
  const sameSet = (a: unknown, b: unknown) => {
    const x = Array.isArray(a) ? [...a].map(String).sort() : [];
    const y = Array.isArray(b) ? [...b].map(String).sort() : [];
    return x.length === y.length && x.every((v, i) => v === y[i]);
  };
  const f = have.features ?? {};
  for (const [name, wantFeature] of Object.entries(w.features)) {
    const haveFeature = (f[name] ?? {}) as Record<string, unknown>;
    for (const [field, value] of Object.entries(wantFeature)) {
      const current = haveFeature[field];
      if (field === "products") {
        const norm = (v: unknown) =>
          (Array.isArray(v) ? v : [])
            .map((p: { product?: unknown; prices?: unknown }) => `${String(p.product)}:${[...(Array.isArray(p.prices) ? p.prices : [])].map(String).sort().join("|")}`)
            .sort()
            .join(",");
        if (norm(current) !== norm(value)) diffs.push(`${name}.products`);
      } else if (Array.isArray(value)) {
        if (!sameSet(current, value)) diffs.push(`${name}.${field}`);
      } else if (current !== undefined && current !== value) {
        diffs.push(`${name}.${field}`);
      } else if (current === undefined && field === "enabled") {
        diffs.push(`${name}.${field}`);
      }
    }
  }
  return diffs;
}

/* ------------------------------------------------------------------ *
 * --simulate: Stripe's answers to the design's open questions
 * ------------------------------------------------------------------ */

async function advanceClock(req: Req, clockId: string, to: number, sleep: (ms: number) => Promise<void>) {
  await req("POST", `/test_helpers/test_clocks/${clockId}/advance`, { frozen_time: to });
  for (let i = 0; i < 90; i++) {
    const clock = await req<{ status: string }>("GET", `/test_helpers/test_clocks/${clockId}`);
    if (clock.status === "ready") return;
    if (clock.status === "internal_failure") throw new SetupStop("Stripe's test clock failed to advance.");
    await sleep(2000);
  }
  throw new SetupStop("Stripe's test clock was still advancing after three minutes.");
}

async function simulate(
  cfg: StripeCallConfig,
  req: Req,
  flags: SetupFlags,
  out: (line: string) => void,
  deps: SetupDeps,
  result: SetupResult,
): Promise<SetupResult> {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let catalog: VerispendCatalog;
  try {
    catalog = await fetchCatalogWith(cfg, "test");
  } catch (err) {
    if (err instanceof CatalogError) {
      out(`The plans aren't set up in this Stripe sandbox yet: ${err.message}`);
      out("Run the script with --yes first, then with --simulate.");
      return result;
    }
    throw err;
  }

  const checks: NonNullable<SetupResult["checks"]> = [];
  result.checks = checks;
  const check = (label: string, ok: boolean, note?: string) => {
    checks.push({ label, ok, note });
    out(`  ${ok ? "✓" : "✗"} ${label}${note ? ` — ${note}` : ""}`);
  };

  const plan = catalog.plans.growth;
  const today = now();
  // The 28th: the latest common sign-up day, where the first bill is furthest away.
  const t0 = Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 28, 12) / 1000;
  out("");
  out(`Simulating on a Stripe test clock that starts on ${formatDay(new Date(t0 * 1000))} (${plan.name} plan):`);

  const clock = await req<{ id: string }>("POST", "/test_helpers/test_clocks", {
    frozen_time: t0,
    name: "verispend-stripe-setup --simulate",
  });
  const madeCustomers: string[] = [];
  const madeSessions: string[] = [];
  try {
    const customer = await req<VsCustomer>("POST", "/customers", {
      name: "Verispend simulation",
      email: SIMULATION_EMAIL,
      test_clock: clock.id,
      metadata: SIM_META,
    });

    /* (a) + (b): the trial exactly as the app makes it, for a new agency (0 client accounts). */
    const trial: StripeParams = {
      ...trialSubscriptionParams({ agencyId: "simulation", customerId: customer.id, plan, accounts: 0, now: new Date(t0 * 1000) }),
      metadata: SIM_META,
    };
    // The first full bill Stripe should put on the trial: the 1st after it ends.
    const anchor = Math.floor(firstBillAfterTrial(new Date(Number(trial.trial_end) * 1000)).getTime() / 1000);
    const trialLabel = "(a) A free trial started on the 28th, with the first bill more than a month later, is accepted";
    let sub: VsSubscription | null = null;
    try {
      sub = await req<VsSubscription>("POST", "/subscriptions", trial);
      check(trialLabel, true, `first bill ${formatDay(new Date(anchor * 1000))}`);
      check("(b) A trial for 0 client accounts is accepted", true);
    } catch (err) {
      const why = describeSetupError(err);
      try {
        sub = await req<VsSubscription>("POST", "/subscriptions", { ...trial, items: [{ price: plan.priceId, quantity: 1 }] });
        check(trialLabel, true, `first bill ${formatDay(new Date(anchor * 1000))}`);
        check("(b) A trial for 0 client accounts is accepted", false, `${why} Set MIN_BILLED_ACCOUNTS = 1.`);
      } catch (err2) {
        check(trialLabel, false, describeSetupError(err2));
      }
    }

    if (!sub) {
      check("(c)/(d) Trial end, resume and first bill", false, "not checked, because the trial could not be made");
    } else {
      const item = planItem(sub) ?? sub.items.data[0];
      try {
        await req("POST", `/subscription_items/${item.id}`, { quantity: 2, proration_behavior: "none" });
        await req("POST", `/subscription_items/${item.id}`, { quantity: 0, proration_behavior: "none" });
        check("(b) Changing the client-account count to 0 is accepted", true);
      } catch (err) {
        check("(b) Changing the client-account count to 0 is accepted", false, `${describeSetupError(err)} Set MIN_BILLED_ACCOUNTS = 1.`);
      }
      // Two client accounts for the first bill.
      await req("POST", `/subscription_items/${item.id}`, { quantity: 2, proration_behavior: "none" });

      /* (d) part 1: the waived setup fee goes on the first bill, as the app adds it. */
      if (catalog.setupFee) {
        try {
          await req("POST", "/invoiceitems", {
            customer: customer.id,
            subscription: sub.id,
            pricing: { price: catalog.setupFee.priceId },
            discounts: [{ coupon: catalog.setupFee.couponId }],
          });
        } catch (err) {
          check("(d) The waived setup fee can be added to the first bill", false, describeSetupError(err));
        }
      }

      /* (c) the trial ends with no card: paused, nothing charged. */
      await advanceClock(req, clock.id, Number(trial.trial_end) + 3600, sleep);
      const ended = await req<VsSubscription>("GET", `/subscriptions/${sub.id}`);
      check("(c) With no card, the trial ends in a pause, not a charge", ended.status === "paused", `status: ${ended.status}`);
      const early = await req<{ data: VsInvoice[] }>("GET", "/invoices", { customer: customer.id, limit: 10 });
      const charged = (early.data ?? []).filter((inv) => inv.total > 0);
      check(
        "(c) Nothing was billed during the trial",
        charged.length === 0,
        charged.length ? `${charged.length} invoice(s) over $0` : undefined,
      );

      /* (c) a card, then resume keeping the 1st as the bill day. */
      const card = await req<VsPaymentMethod>("POST", "/payment_methods/pm_card_visa/attach", { customer: customer.id });
      await req("POST", `/customers/${customer.id}`, { invoice_settings: { default_payment_method: card.id } });
      if (ended.status === "paused") {
        try {
          const resumed = await req<VsSubscription>("POST", `/subscriptions/${sub.id}/resume`, {
            billing_cycle_anchor: { type: "unchanged" },
            proration_behavior: "none",
          });
          const kept = resumed.billing_cycle_anchor === undefined || resumed.billing_cycle_anchor === sub.billing_cycle_anchor;
          check(
            "(c) Adding a card and resuming keeps the bill day on the 1st",
            resumed.status === "active" && kept,
            `status: ${resumed.status}, bill day ${formatDay(new Date((resumed.billing_cycle_anchor ?? anchor) * 1000))}`,
          );
        } catch (err) {
          check("(c) Adding a card and resuming keeps the bill day on the 1st", false, describeSetupError(err));
        }
      }

      /* (d) part 2: the first bill, two hours after the 1st (Stripe holds a new invoice as a draft for an hour). */
      await advanceClock(req, clock.id, anchor + 2 * 3600, sleep);
      const invoices = (await req<{ data: VsInvoice[] }>("GET", "/invoices", { customer: customer.id, limit: 10 })).data ?? [];
      const setupProduct = catalog.setupFee?.productId ?? null;
      if (catalog.setupFee) {
        const fee = catalog.setupFee.amount;
        const line = invoices
          .flatMap((inv) => inv.lines?.data ?? [])
          .find((l) => l.pricing?.price_details?.product === setupProduct);
        const discount = (line?.discount_amounts ?? []).reduce((s, d) => s + (d?.amount ?? 0), 0);
        check(
          `(d) The setup fee shows on the first bill as ${formatUsd(fee)} − ${formatUsd(fee)}`,
          Boolean(line) && line!.amount === fee && discount === fee,
          line ? `${formatUsd(line.amount)} − ${formatUsd(discount)}` : "no setup-fee line found",
        );
      }
      const firstBill = invoices.find((inv) =>
        (inv.lines?.data ?? []).some((l) => planForProductId(l.pricing?.price_details?.product) !== null && l.amount > 0),
      );
      const expected = 2 * plan.unitAmount;
      check(
        `(d) The first bill is 2 client accounts × ${formatUsd(plan.unitAmount)} = ${money(expected)}`,
        Boolean(firstBill) && firstBill!.total === expected,
        firstBill
          ? `${invoiceDescription(firstBill, setupProduct)}: ${money(firstBill.total)}, ${firstBill.status}`
          : "no bill found after the 1st",
      );
    }

    /* (e) Checkout, exactly as the app sends it, then with 0 accounts. */
    const buyer = await req<VsCustomer>("POST", "/customers", {
      name: "Verispend simulation (Checkout)",
      email: SIMULATION_EMAIL,
      metadata: SIM_META,
    });
    madeCustomers.push(buyer.id);
    const base = buyNowCheckoutParams({
      agencyId: "simulation",
      customerId: buyer.id,
      plan,
      accounts: 3,
      successUrl: `${flags.appUrl}/billing?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${flags.appUrl}/billing/plan?canceled=1`,
      setupFee: catalog.setupFee,
      now: now(),
    });
    const exact: StripeParams = {
      ...base,
      client_reference_id: "simulation",
      metadata: SIM_META,
      subscription_data: { ...(base.subscription_data as StripeParams), metadata: SIM_META },
    };
    try {
      const session = await req<VsCheckoutSession>("POST", "/checkout/sessions", exact);
      madeSessions.push(session.id);
      check("(e) Buy-now Checkout, exactly as the app sends it, is accepted", true);
    } catch (err) {
      check("(e) Buy-now Checkout, exactly as the app sends it, is accepted", false, describeSetupError(err));
    }
    try {
      const zero = await req<VsCheckoutSession>("POST", "/checkout/sessions", {
        ...exact,
        line_items: [{ price: plan.priceId, quantity: 0 }],
      });
      madeSessions.push(zero.id);
      check("(e) Checkout for 0 client accounts", true, "accepted (the app sends at least 1 anyway)");
    } catch {
      check("(e) Checkout for 0 client accounts", true, "refused, which is fine: the app always sends at least 1");
    }

    /* (f) the portal opens with the Verispend settings. */
    if (catalog.portalConfigurationId) {
      try {
        await req("POST", "/billing_portal/sessions", {
          customer: customer.id,
          configuration: catalog.portalConfigurationId,
          return_url: `${flags.appUrl}/billing`,
          flow_data: {
            type: "payment_method_update",
            after_completion: { type: "redirect", redirect: { return_url: `${flags.appUrl}/billing` } },
          },
        });
        check("(f) The billing portal opens with the Verispend settings", true);
      } catch (err) {
        check("(f) The billing portal opens with the Verispend settings", false, describeSetupError(err));
      }
    } else {
      check("(f) The billing portal opens with the Verispend settings", false, "no Verispend portal settings: run with --yes first");
    }
  } finally {
    for (const id of madeSessions) await req("POST", `/checkout/sessions/${id}/expire`).catch(() => undefined);
    for (const id of madeCustomers) await req("DELETE", `/customers/${id}`).catch(() => undefined);
    try {
      await req("DELETE", `/test_helpers/test_clocks/${clock.id}`);
      out("  Cleaned up: the test clock (with its customer and subscription), the Checkout customer and its sessions.");
    } catch (err) {
      out(`  Couldn't delete the test clock (${describeSetupError(err)}). Stripe deletes it by itself after 30 days.`);
    }
  }

  const failed = checks.filter((c) => !c.ok);
  out("");
  out(failed.length === 0 ? "All checks passed ✓" : `${failed.length} check(s) failed ✗ — stop here and say which ones.`);
  result.ok = failed.length === 0;
  return result;
}
