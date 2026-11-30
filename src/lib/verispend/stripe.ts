/**
 * Verispend billing: the one door to Stripe.
 *
 * Every Verispend call goes through `vsRequest` / `vsList`, which take the key
 * and API root from `verispendCallConfig()` — VERISPEND_STRIPE_SECRET_KEY and
 * nothing else. Reflexion's live billing has its own key and its own code
 * (`@/lib/stripe/client`'s `stripeRequest`), and nothing here reaches it.
 *
 * The interfaces list the few fields the billing code reads. Stripe returns far
 * more; the extra optional fields are the ones `setup.ts --simulate` and the
 * invoice descriptions use.
 *
 * No database and no "server-only": the setup script imports this under tsx.
 */
import { stripeListWith, stripeRequestWith, type StripeParams } from "@/lib/stripe/client";
import { verispendCallConfig } from "./config";

export type { StripeParams };

/** One Stripe call with the Verispend key. Rejects with VerispendNotConfigured when the key is unset. */
export async function vsRequest<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  params?: StripeParams,
  opts?: { idempotencyKey?: string },
): Promise<T> {
  return stripeRequestWith<T>(verispendCallConfig(), method, path, params, opts);
}

/** Every page of a list endpoint, with the Verispend key. */
export async function vsList<T extends { id: string }>(path: string, params?: StripeParams): Promise<T[]> {
  return stripeListWith<T>(verispendCallConfig(), path, params);
}

export interface VsProduct {
  id: string;
  name: string;
  active: boolean;
  metadata: Record<string, string>;
  unit_label: string | null;
}

export interface VsPrice {
  id: string;
  lookup_key: string | null;
  unit_amount: number | null;
  currency: string;
  active: boolean;
  billing_scheme: string;
  type: "recurring" | "one_time";
  recurring: { interval: string; interval_count: number; usage_type: string; meter?: string | null } | null;
  product: string | VsProduct;
  metadata: Record<string, string>;
  nickname?: string | null;
}

export interface VsCard {
  brand: string;
  display_brand?: string | null;
  last4: string;
  exp_month: number;
  exp_year: number;
}

export interface VsPaymentMethod {
  id: string;
  type: string;
  card?: VsCard;
  customer?: string | null;
}

export interface VsCustomer {
  id: string;
  email: string | null;
  name: string | null;
  metadata: Record<string, string>;
  livemode: boolean;
  invoice_settings?: { default_payment_method: string | VsPaymentMethod | null };
}

export interface VsSubscriptionItem {
  id: string;
  quantity?: number;
  price: VsPrice;
  current_period_start: number;
  current_period_end: number;
}

export interface VsSubscription {
  id: string;
  status: string;
  livemode: boolean;
  created: number;
  customer: string | VsCustomer;
  metadata: Record<string, string>;
  trial_end: number | null;
  cancel_at: number | null;
  canceled_at: number | null;
  default_payment_method: string | VsPaymentMethod | null;
  items: { data: VsSubscriptionItem[] };
  /** Where whole-month bills start. Read by `--simulate` to prove a resume keeps it. */
  billing_cycle_anchor?: number;
}

export interface VsCheckoutSession {
  id: string;
  url: string | null;
  status: "open" | "complete" | "expired";
  mode: string;
  livemode: boolean;
  payment_status: string;
  customer: string | null;
  subscription: string | null;
  client_reference_id: string | null;
  metadata: Record<string, string>;
}

export interface VsInvoiceLine {
  id: string;
  /** Before discounts; the discounts are in `discount_amounts`. */
  amount: number;
  quantity: number | null;
  description: string | null;
  pricing?: {
    price_details?: { price: string; product: string } | null;
    unit_amount_decimal?: string | null;
  } | null;
  discount_amounts?: Array<{ amount: number; discount?: string | null }> | null;
}

export interface VsInvoice {
  id: string;
  number: string | null;
  status: string | null;
  total: number;
  amount_due: number;
  amount_paid: number;
  created: number;
  hosted_invoice_url: string | null;
  invoice_pdf: string | null;
  customer: string;
  lines: { data: VsInvoiceLine[] };
}

export interface VsEvent {
  id: string;
  type: string;
  livemode: boolean;
  created: number;
  api_version: string | null;
  data: {
    object: { id: string; object: string } & Record<string, unknown>;
    previous_attributes?: Record<string, unknown>;
  };
}
