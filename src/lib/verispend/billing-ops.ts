/**
 * Verispend billing: every Stripe call the app makes, and nothing else — no
 * database, no session. `start.ts`, `sync.ts`, `webhook.ts` and `summary.ts`
 * decide WHEN to call these; this file decides exactly WHAT is sent.
 *
 * The parameter builders are pure and exported, so tests (and the setup
 * script's `--simulate`) check the exact form Stripe receives.
 *
 * Idempotency keys go on creates only. An update must never carry one: Stripe
 * replays a key's first answer for 24 hours, so a quantity that went 4 → 5 → 4
 * → 5 in a day would have its last change silently dropped
 * (see `@/lib/stripe/client`).
 *
 * No database and no "server-only": the setup script imports this under tsx.
 */
import type { StripeParams } from "@/lib/stripe/client";
import { AGENCY_META, APP_META, PLAN_META, planForProductId, verispendMode, VerispendNotConfigured } from "./config";
import type { VerispendCatalog } from "./catalog";
import {
  vsRequest,
  type VsCheckoutSession,
  type VsCustomer,
  type VsInvoice,
  type VsInvoiceLine,
  type VsPaymentMethod,
  type VsSubscription,
  type VsSubscriptionItem,
} from "./stripe";
import {
  MIN_BILLED_ACCOUNTS,
  TRIAL,
  clientAccountsLabel,
  firstOfNextMonthUtc,
  formatDay,
  formatUsd,
  type CardSummary,
  type PlanOffer,
} from "./verispend-shared";

export type PortalFlow = "payment_method_update" | "subscription_update";

export interface CheckoutInput {
  agencyId: string;
  customerId: string;
  plan: PlanOffer;
  accounts: number;
  successUrl: string;
  cancelUrl: string;
  setupFee: VerispendCatalog["setupFee"];
  now?: Date;
}

export interface TrialInput {
  agencyId: string;
  customerId: string;
  plan: PlanOffer;
  accounts: number;
  now?: Date;
}

const DAY_SEC = 86_400;
/** Checkout links stay usable for an hour (Stripe allows 30 minutes to 24 hours). */
const CHECKOUT_TTL_SEC = 3600;

const unix = (d: Date) => Math.floor(d.getTime() / 1000);

/** A client-account count as a whole number ≥ 0 (a bad value counts as 0, never NaN). */
function wholeCount(n: number): number {
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

const seg = (id: string) => encodeURIComponent(id);

/* ------------------------------------------------------------------ *
 * Creates
 * ------------------------------------------------------------------ */

/** POST /customers, Idempotency-Key verispend-customer-<agencyId>-<mode>; metadata verispend_agency_id + app. */
export async function createCustomer(input: {
  agencyId: string;
  agencyName: string;
  email: string | null;
}): Promise<VsCustomer> {
  const mode = verispendMode();
  if (!mode) throw new VerispendNotConfigured();
  return vsRequest<VsCustomer>(
    "POST",
    "/customers",
    {
      name: input.agencyName,
      email: input.email ?? undefined,
      metadata: { [AGENCY_META]: input.agencyId, ...APP_META },
    },
    { idempotencyKey: `verispend-customer-${input.agencyId}-${mode}` },
  );
}

/**
 * Pure: the exact form params for buy-now Checkout (exported for tests and --simulate).
 *
 * Nothing is charged today: `billing_cycle_anchor_config` puts the first bill on
 * the next 1st at 00:00 UTC and `proration_behavior=none` makes the days until
 * then free. The config form, not a timestamp, so a session opened before
 * midnight on the last day and paid after it still anchors to a 1st.
 *
 * Never sent: the payment-method-types list (a 400 since 2026-09-30.endive),
 * Reflexion's metadata key, or any trial parameter.
 */
export function buyNowCheckoutParams(input: CheckoutInput): StripeParams {
  const now = input.now ?? new Date();
  const firstBill = firstOfNextMonthUtc(now);
  const waived = input.setupFee ? ` The ${formatUsd(input.setupFee.amount)} agency setup fee is waived.` : "";
  const metadata = { [AGENCY_META]: input.agencyId, [PLAN_META]: input.plan.id };
  return {
    mode: "subscription",
    customer: input.customerId,
    client_reference_id: input.agencyId,
    metadata,
    // Checkout wants at least 1; the real count is synced right after it completes.
    line_items: [{ price: input.plan.priceId, quantity: Math.max(1, wholeCount(input.accounts)) }],
    subscription_data: {
      billing_mode: { type: "flexible" },
      billing_cycle_anchor_config: { day_of_month: 1, hour: 0, minute: 0, second: 0 },
      proration_behavior: "none",
      metadata,
    },
    billing_address_collection: "required",
    customer_update: { name: "auto", address: "auto" },
    tax_id_collection: { enabled: true },
    custom_text: {
      submit: {
        message:
          `Nothing is charged today. Your first bill is on ${formatDay(firstBill)}, for the client accounts ` +
          `you have then, and on the 1st of every month after that.${waived}`,
      },
    },
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    expires_at: unix(now) + CHECKOUT_TTL_SEC,
  };
}

/** POST /checkout/sessions with buyNowCheckoutParams. No idempotency key (a new session per click is fine). */
export async function createBuyNowCheckout(input: CheckoutInput): Promise<VsCheckoutSession> {
  return vsRequest<VsCheckoutSession>("POST", "/checkout/sessions", buyNowCheckoutParams(input));
}

/**
 * Pure: the exact params for the API trial.
 *
 * Checkout cannot combine a trial with an anchor, so the trial is made with the
 * Subscriptions API: 14 days, no card, then whole months from the 1st after the
 * month the trial ends in. No card at the end → Stripe PAUSES it (never bills).
 *
 * The trial runs from the start of the current minute. The create carries a
 * fixed idempotency key, and Stripe refuses a reused key with a different form
 * (`idempotency_error`) for 24 hours: whole minutes make a quick retry send the
 * identical form, so Stripe hands back the first subscription instead.
 */
export function trialSubscriptionParams(input: TrialInput): StripeParams {
  const now = input.now ?? new Date();
  const trialEnd = Math.floor(unix(now) / 60) * 60 + TRIAL.days * DAY_SEC;
  return {
    customer: input.customerId,
    items: [{ price: input.plan.priceId, quantity: Math.max(MIN_BILLED_ACCOUNTS, wholeCount(input.accounts)) }],
    trial_end: trialEnd,
    /*
     * 🔴 The rule, not a date. Stripe refuses an explicit `billing_cycle_anchor`
     * more than one billing period after the subscription is created, and the
     * 1st after a trial started late in a month is further than that (Stripe's
     * sandbox refused it, `--simulate` check (a), 30 Nov 2026). With the config,
     * Stripe puts the first full bill on the 1st after the trial ends — "the date
     * for the first full invoice always falls within one billing period from …
     * the ending of a free trial" — and `proration_behavior=none` makes the days
     * between the trial's end and that 1st free. Same rule as buy-now Checkout.
     */
    billing_cycle_anchor_config: { day_of_month: 1, hour: 0, minute: 0, second: 0 },
    proration_behavior: "none",
    trial_settings: { end_behavior: { missing_payment_method: "pause" } },
    billing_mode: { type: "flexible" },
    metadata: { [AGENCY_META]: input.agencyId, [PLAN_META]: input.plan.id },
  };
}

/** POST /subscriptions, Idempotency-Key verispend-trial-<agencyId>-<planId>. */
export async function createTrialSubscription(input: TrialInput): Promise<VsSubscription> {
  return vsRequest<VsSubscription>("POST", "/subscriptions", trialSubscriptionParams(input), {
    idempotencyKey: `verispend-trial-${input.agencyId}-${input.plan.id}`,
  });
}

/**
 * POST /invoiceitems {customer, subscription, pricing[price], discounts[0][coupon]},
 * Idempotency-Key verispend-setup-fee-<subscriptionId>.
 *
 * Lands on that subscription's next (first) invoice as $1,500 − $1,500. Not
 * passed to Checkout: Checkout refuses one-time lines when proration is `none`.
 */
export async function addWaivedSetupFee(input: {
  customerId: string;
  subscriptionId: string;
  setupFee: NonNullable<VerispendCatalog["setupFee"]>;
}): Promise<{ id: string }> {
  const item = await vsRequest<{ id: string }>(
    "POST",
    "/invoiceitems",
    {
      customer: input.customerId,
      subscription: input.subscriptionId,
      pricing: { price: input.setupFee.priceId },
      discounts: [{ coupon: input.setupFee.couponId }],
    },
    { idempotencyKey: `verispend-setup-fee-${input.subscriptionId}` },
  );
  return { id: item.id };
}

/**
 * POST /billing_portal/sessions with configuration (when known), return_url and optional flow_data.
 *
 * A flow sends the agency straight back to `returnUrl` when it is done
 * (`after_completion: redirect`), so the Billing page re-reads Stripe at once.
 * `subscription_update` needs the subscription; without one it opens the
 * portal's home page instead.
 */
export async function createPortalSession(input: {
  customerId: string;
  configurationId: string | null;
  returnUrl: string;
  flow?: PortalFlow;
  subscriptionId?: string;
}): Promise<{ url: string }> {
  const back = { type: "redirect", redirect: { return_url: input.returnUrl } };
  let flowData: StripeParams | undefined;
  if (input.flow === "payment_method_update") {
    flowData = { type: "payment_method_update", after_completion: back };
  } else if (input.flow === "subscription_update" && input.subscriptionId) {
    flowData = {
      type: "subscription_update",
      subscription_update: { subscription: input.subscriptionId },
      after_completion: back,
    };
  }
  const session = await vsRequest<{ url: string }>("POST", "/billing_portal/sessions", {
    customer: input.customerId,
    configuration: input.configurationId ?? undefined,
    return_url: input.returnUrl,
    flow_data: flowData,
  });
  return { url: session.url };
}

/* ------------------------------------------------------------------ *
 * Reads and updates
 * ------------------------------------------------------------------ */

/** GET /subscriptions/{id}?expand[0]=default_payment_method&expand[1]=customer.invoice_settings.default_payment_method */
export async function getSubscription(id: string): Promise<VsSubscription> {
  return vsRequest<VsSubscription>("GET", `/subscriptions/${seg(id)}`, {
    expand: ["default_payment_method", "customer.invoice_settings.default_payment_method"],
  });
}

export async function getCheckoutSession(id: string): Promise<VsCheckoutSession> {
  return vsRequest<VsCheckoutSession>("GET", `/checkout/sessions/${seg(id)}`);
}

/**
 * POST /subscription_items/{item} {quantity, proration_behavior:"none"}; NO idempotency key.
 * No proration ever: a client added or archived mid-month changes the NEXT bill only.
 */
export async function setItemQuantity(itemId: string, quantity: number): Promise<void> {
  await vsRequest("POST", `/subscription_items/${seg(itemId)}`, {
    quantity: Math.max(MIN_BILLED_ACCOUNTS, wholeCount(quantity)),
    proration_behavior: "none",
  });
}

/** POST /subscriptions/{id}/resume {billing_cycle_anchor[type]=unchanged, proration_behavior=none}. */
export async function resumeSubscription(id: string): Promise<VsSubscription> {
  return vsRequest<VsSubscription>("POST", `/subscriptions/${seg(id)}/resume`, {
    billing_cycle_anchor: { type: "unchanged" },
    proration_behavior: "none",
  });
}

/** DELETE /subscriptions/{id} — only for a duplicate made by a second Checkout tab. */
export async function cancelSubscriptionNow(id: string): Promise<void> {
  await vsRequest("DELETE", `/subscriptions/${seg(id)}`);
}

/**
 * If neither the subscription nor the customer has a default card:
 * GET /customers/{id}/payment_methods?type=card&limit=1, then
 * POST /customers/{id} invoice_settings[default_payment_method].
 *
 * Reads the customer first only when `sub.customer` was not expanded.
 */
export async function ensureDefaultCard(sub: VsSubscription): Promise<void> {
  if (pmId(sub.default_payment_method)) return;
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  const customer =
    typeof sub.customer !== "string" && sub.customer.invoice_settings
      ? sub.customer
      : await vsRequest<VsCustomer>("GET", `/customers/${seg(customerId)}`);
  if (pmId(customer.invoice_settings?.default_payment_method ?? null)) return;

  const cards = await vsRequest<{ data: VsPaymentMethod[] }>("GET", `/customers/${seg(customerId)}/payment_methods`, {
    type: "card",
    limit: 1,
  });
  const card = cards.data?.[0];
  if (!card) return;
  await vsRequest("POST", `/customers/${seg(customerId)}`, {
    invoice_settings: { default_payment_method: card.id },
  });
}

/** POST /invoices/create_preview {subscription}; null on any error. */
export async function previewNextInvoice(subscriptionId: string): Promise<VsInvoice | null> {
  try {
    return await vsRequest<VsInvoice>("POST", "/invoices/create_preview", { subscription: subscriptionId });
  } catch {
    return null;
  }
}

/** GET /invoices?customer=…&limit=12 (one page, newest first). */
export async function listInvoices(customerId: string, limit = 12): Promise<VsInvoice[]> {
  const page = await vsRequest<{ data: VsInvoice[] }>("GET", "/invoices", { customer: customerId, limit });
  return page.data ?? [];
}

/* ------------------------------------------------------------------ *
 * Pure helpers
 * ------------------------------------------------------------------ */

function pmId(pm: string | VsPaymentMethod | null | undefined): string | null {
  if (!pm) return null;
  return typeof pm === "string" ? pm : pm.id;
}

const productIdOf = (product: string | { id: string } | null | undefined) =>
  !product ? null : typeof product === "string" ? product : product.id;

/** The item whose price.product is a plan product. */
export function planItem(sub: VsSubscription): VsSubscriptionItem | null {
  return sub.items?.data?.find((item) => planForProductId(productIdOf(item.price?.product)) !== null) ?? null;
}

const BRANDS: Record<string, string> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  american_express: "American Express",
  discover: "Discover",
  diners: "Diners Club",
  diners_club: "Diners Club",
  jcb: "JCB",
  unionpay: "UnionPay",
  cartes_bancaires: "Cartes Bancaires",
  eftpos_au: "eftpos",
  interac: "Interac",
  link: "Link",
  unknown: "Card",
};

/** "visa" → "Visa", "cartes_bancaires" → "Cartes Bancaires"; an unknown brand is title-cased. */
function brandName(raw: string): string {
  const key = raw.trim().toLowerCase();
  if (BRANDS[key]) return BRANDS[key];
  const words = key.split(/[_\s]+/).filter(Boolean);
  return words.length ? words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") : "Card";
}

function cardSummary(pm: string | VsPaymentMethod | null | undefined): CardSummary | null {
  if (!pm || typeof pm === "string" || !pm.card) return null;
  const { card } = pm;
  // The database refuses anything but exactly 4 digits; never hand it more.
  if (typeof card.last4 !== "string" || !/^\d{4}$/.test(card.last4)) return null;
  if (!Number.isInteger(card.exp_month) || !Number.isInteger(card.exp_year)) return null;
  return {
    brand: brandName(card.display_brand || card.brand || ""),
    last4: card.last4,
    expMonth: card.exp_month,
    expYear: card.exp_year,
  };
}

/** sub.default_payment_method, then the (expanded) customer's invoice default. Brand, last 4, expiry only. */
export function cardFrom(sub: VsSubscription): CardSummary | null {
  const own = cardSummary(sub.default_payment_method);
  if (own) return own;
  if (sub.customer && typeof sub.customer !== "string") {
    return cardSummary(sub.customer.invoice_settings?.default_payment_method ?? null);
  }
  return null;
}

/** Cents per unit on an invoice line: Stripe's decimal string, else amount ÷ quantity. */
function unitCents(line: VsInvoiceLine): number | null {
  const decimal = line.pricing?.unit_amount_decimal;
  if (decimal != null && decimal !== "" && Number.isFinite(Number(decimal))) return Number(decimal);
  if (line.quantity && line.quantity > 0) return line.amount / line.quantity;
  return null;
}

/**
 * "5 client accounts × $12" [+ " · agency setup $1,500 waived"].
 *
 * "Waived" only when the line's discounts take off all of it; a setup line
 * without that proof reads "agency setup $1,500". Stripe's $0 invoice at the
 * start of a trial reads "Free trial".
 */
export function invoiceDescription(inv: VsInvoice, setupFeeProductId: string | null): string {
  const lines = inv.lines?.data ?? [];
  const productOf = (line: VsInvoiceLine) => line.pricing?.price_details?.product ?? null;
  const parts: string[] = [];

  const plan = lines.find((line) => planForProductId(productOf(line)) !== null);
  if (plan && plan.amount === 0 && /\btrial\b/i.test(plan.description ?? "")) {
    // Stripe's $0 invoice at the start of a free trial.
    parts.push("free trial");
  } else if (plan) {
    const accounts = clientAccountsLabel(wholeCount(plan.quantity ?? 0));
    const unit = unitCents(plan);
    parts.push(unit === null ? accounts : `${accounts} × ${formatUsd(unit)}`);
  }

  const setup = setupFeeProductId ? lines.find((line) => productOf(line) === setupFeeProductId) : undefined;
  if (setup) {
    const discount = (setup.discount_amounts ?? []).reduce((sum, d) => sum + (d?.amount ?? 0), 0);
    parts.push(
      setup.amount > 0 && discount >= setup.amount
        ? `agency setup ${formatUsd(setup.amount)} waived`
        : `agency setup ${formatUsd(Math.max(0, setup.amount - discount))}`,
    );
  }

  if (parts.length === 0) return lines.find((line) => line.description)?.description ?? "Invoice";
  const text = parts.join(" · ");
  return text[0].toUpperCase() + text.slice(1);
}
