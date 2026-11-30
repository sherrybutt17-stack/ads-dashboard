/**
 * Verispend billing: the plans and the setup fee, read from Stripe by lookup key.
 *
 * Stripe is the record for prices. The app never hard-codes an amount: the plan
 * page, the trial and Checkout all use what this returns, so a price changed
 * with `scripts/verispend-stripe-setup.ts --yes --reprice` reaches the app
 * within the 10-minute cache without a deploy.
 *
 * The setup fee is reported only when BOTH the active `verispend_setup_fee`
 * price and the 100% coupon `verispend_setup_waived` exist. Archiving the price
 * (`--no-setup-fee`) therefore removes the "waived" line app-wide.
 *
 * No database and no "server-only": the setup script's `--simulate` uses
 * `fetchCatalogWith` under tsx.
 */
import { StripeApiError, stripeListWith, stripeRequestWith, type StripeCallConfig } from "@/lib/stripe/client";
import {
  APP_META,
  OTHER_LOOKUP_KEYS,
  OTHER_PRODUCT_IDS,
  PLAN_LOOKUP_KEYS,
  PLAN_PRODUCT_IDS,
  SETUP_WAIVER_COUPON,
  verispendCallConfig,
  verispendMode,
  VerispendNotConfigured,
  type VerispendMode,
} from "./config";
import type { VsPrice, VsProduct } from "./stripe";
import {
  PLAN_COPY,
  VERISPEND_PLAN_IDS,
  type CatalogView,
  type PlanOffer,
  type VerispendPlanId,
} from "./verispend-shared";

export interface VerispendCatalog {
  mode: VerispendMode;
  plans: Record<VerispendPlanId, PlanOffer>;
  setupFee: { priceId: string; productId: string; amount: number; couponId: string } | null;
  portalConfigurationId: string | null;
  loadedAt: number;
}

/** The plans in Stripe are missing or not what the app can sell. Message is for logs and the setup script. */
export class CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogError";
  }
}

const TTL_MS = 10 * 60_000;

interface VsCoupon {
  id: string;
  valid: boolean;
  percent_off: number | null;
  amount_off: number | null;
}

interface VsPortalConfiguration {
  id: string;
  active: boolean;
  metadata: Record<string, string> | null;
}

const cache = new Map<string, VerispendCatalog>();
const inflight = new Map<string, Promise<VerispendCatalog>>();

/**
 * GET /prices?lookup_keys[0..3]=<3 plans + setup fee>&active=true&expand[0]=data.product
 * GET /coupons/verispend_setup_waived            (404 → setupFee null)
 * GET /billing_portal/configurations?active=true → first with metadata.app === "verispend"
 * Refuses (CatalogError) a plan price that is missing, not usd, not monthly/1, not licensed per_unit.
 * Cached in module memory for 10 minutes per mode; { fresh: true } bypasses.
 */
export async function loadCatalog(opts: { fresh?: boolean } = {}): Promise<VerispendCatalog> {
  const cfg = verispendCallConfig();
  const mode = verispendMode();
  if (!mode) throw new VerispendNotConfigured();
  // The API root is part of the key so the local fake and real Stripe never share an entry.
  const cacheKey = `${mode}|${cfg.baseUrl ?? ""}`;

  if (!opts.fresh) {
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.loadedAt < TTL_MS) return hit;
    const pending = inflight.get(cacheKey);
    if (pending) return pending;
  }

  const load = fetchCatalogWith(cfg, mode).then((catalog) => {
    cache.set(cacheKey, catalog);
    return catalog;
  });
  inflight.set(cacheKey, load);
  const clear = () => {
    if (inflight.get(cacheKey) === load) inflight.delete(cacheKey);
  };
  load.then(clear, clear);
  return load;
}

/** The uncached load, with an explicit key. `loadCatalog` and `setup.ts --simulate` use it. */
export async function fetchCatalogWith(cfg: StripeCallConfig, mode: VerispendMode): Promise<VerispendCatalog> {
  const lookupKeys = [...VERISPEND_PLAN_IDS.map((id) => PLAN_LOOKUP_KEYS[id]), OTHER_LOOKUP_KEYS.setupFee];
  const [prices, coupon, portals] = await Promise.all([
    stripeRequestWith<{ data: VsPrice[] }>(cfg, "GET", "/prices", {
      lookup_keys: lookupKeys,
      active: true,
      expand: ["data.product"],
    }),
    getCoupon(cfg),
    stripeListWith<VsPortalConfiguration>(cfg, "/billing_portal/configurations", { active: true }),
  ]);

  const byKey = new Map<string, VsPrice>();
  for (const price of prices.data ?? []) {
    if (price.lookup_key) byKey.set(price.lookup_key, price);
  }

  const plans = {} as Record<VerispendPlanId, PlanOffer>;
  for (const id of VERISPEND_PLAN_IDS) plans[id] = planOffer(id, byKey.get(PLAN_LOOKUP_KEYS[id]));

  const portal = portals.find((c) => c.active !== false && c.metadata?.app === APP_META.app);

  return {
    mode,
    plans,
    setupFee: setupFeeFrom(byKey.get(OTHER_LOOKUP_KEYS.setupFee), coupon),
    portalConfigurationId: portal?.id ?? null,
    loadedAt: Date.now(),
  };
}

/** The plan page's view: plain data, safe to hand to a client component. */
export function toCatalogView(cat: VerispendCatalog, testMode: boolean): CatalogView {
  return {
    plans: VERISPEND_PLAN_IDS.map((id) => cat.plans[id]),
    setupFeeWaived: cat.setupFee ? { amount: cat.setupFee.amount } : null,
    testMode,
  };
}

export function __resetCatalogCacheForTests(): void {
  cache.clear();
  inflight.clear();
}

/* ------------------------------------------------------------------ */

async function getCoupon(cfg: StripeCallConfig): Promise<VsCoupon | null> {
  try {
    return await stripeRequestWith<VsCoupon>(cfg, "GET", `/coupons/${SETUP_WAIVER_COUPON}`);
  } catch (err) {
    if (err instanceof StripeApiError && err.status === 404) return null;
    throw err;
  }
}

function productOf(price: VsPrice): { id: string; product: VsProduct | null } {
  return typeof price.product === "string"
    ? { id: price.product, product: null }
    : { id: price.product.id, product: price.product };
}

const WHOLE = /^\d{1,9}$/;

function planOffer(id: VerispendPlanId, price: VsPrice | undefined): PlanOffer {
  const key = PLAN_LOOKUP_KEYS[id];
  if (!price) {
    throw new CatalogError(
      `No active Stripe price has the lookup key ${key}. Run scripts/verispend-stripe-setup.ts --yes.`,
    );
  }
  const wrong = (what: string) =>
    new CatalogError(`Stripe price ${price.id} (${key}) ${what}. Fix it with scripts/verispend-stripe-setup.ts.`);

  if (price.currency !== "usd") throw wrong(`is in ${price.currency}, not usd`);
  if (price.type !== "recurring" || !price.recurring) throw wrong("is not a recurring price");
  if (price.recurring.interval !== "month" || price.recurring.interval_count !== 1) {
    throw wrong(`bills every ${price.recurring.interval_count} ${price.recurring.interval}, not every month`);
  }
  if (price.recurring.usage_type !== "licensed") throw wrong(`is ${price.recurring.usage_type}, not licensed`);
  if (price.billing_scheme !== "per_unit") throw wrong(`is ${price.billing_scheme}, not per_unit`);
  if (typeof price.unit_amount !== "number" || !Number.isInteger(price.unit_amount) || price.unit_amount <= 0) {
    throw wrong("has no whole-cent amount");
  }

  const { id: productId, product } = productOf(price);
  // Subscriptions are mapped back to plans by product id (planForProductId), so it must be the fixed one.
  if (productId !== PLAN_PRODUCT_IDS[id]) throw wrong(`belongs to product ${productId}, not ${PLAN_PRODUCT_IDS[id]}`);
  if (!product) throw wrong("came back without its product");
  if (product.active === false) throw wrong(`is on the archived product ${productId}`);

  const runs = product.metadata?.ai_runs_included ?? "";
  if (!WHOLE.test(runs)) throw wrong(`has no ai_runs_included on its product (found "${runs}")`);
  const cap = product.metadata?.max_runs_per_account ?? "";

  return {
    id,
    name: PLAN_COPY[id].name,
    priceId: price.id,
    unitAmount: price.unit_amount,
    aiRunsIncluded: Number(runs),
    maxRunsPerAccount: WHOLE.test(cap) ? Number(cap) : null,
  };
}

/** The waived setup fee, or null when it is switched off or not fully set up. Never throws. */
function setupFeeFrom(price: VsPrice | undefined, coupon: VsCoupon | null): VerispendCatalog["setupFee"] {
  if (!price || !coupon) return null;
  const { id: productId } = productOf(price);
  const usable =
    price.active !== false &&
    price.currency === "usd" &&
    price.type === "one_time" &&
    typeof price.unit_amount === "number" &&
    Number.isInteger(price.unit_amount) &&
    price.unit_amount > 0 &&
    productId === OTHER_PRODUCT_IDS.setupFee;
  // Only a coupon that takes off all of it may be called "waived".
  const waives = coupon.valid !== false && coupon.percent_off === 100;
  if (!usable || !waives) return null;
  return { priceId: price.id, productId, amount: price.unit_amount as number, couponId: coupon.id };
}
