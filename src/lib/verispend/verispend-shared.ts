/**
 * Verispend billing: values shared by the server and the browser.
 * No database, no environment, no network — safe in a client bundle.
 */

export const VERISPEND_PLAN_IDS = ["starter", "growth", "scale"] as const;
export type VerispendPlanId = (typeof VERISPEND_PLAN_IDS)[number];

/** Preselected on the plan page (the design's "Popular" plan). */
export const DEFAULT_PLAN: VerispendPlanId = "growth";

export type StartMode = "trial" | "buy";

/** Spec: 14 days, up to 10 client accounts, 10 AI runs each. Admin-editable later. */
export const TRIAL = { days: 14, maxClientAccounts: 10, aiRunsPerAccount: 10 } as const;

/**
 * Lowest quantity sent to Stripe. 0 per the spec ("quantity = non-archived
 * client accounts"). Raise to 1 ONLY if the sandbox check (`--simulate`) shows
 * Stripe refusing 0 on a subscription item.
 */
export const MIN_BILLED_ACCOUNTS = 0;

export const BILLING_STATUSES = [
  "needs_plan",
  "trialing",
  "active",
  "past_due",
  "paused",
  "canceled",
  "unpaid",
  "incomplete",
  "incomplete_expired",
] as const;
export type BillingStatus = (typeof BILLING_STATUSES)[number];

/**
 * One line of a plan's feature list. `soon`: sold as part of the plan but not
 * built yet, and shown as "Coming soon" until it is.
 */
export interface PlanBullet {
  text: string;
  soon?: true;
}

/**
 * AI runs are counted per plan (Stripe holds the numbers), but nothing uses
 * them yet: the AI features they pay for are still to be built.
 */
export const AI_RUNS_LIVE = false;

/** Product copy that is not a price. Numbers (price, AI runs) come from Stripe. */
export const PLAN_COPY: Record<
  VerispendPlanId,
  { name: string; bullets: readonly PlanBullet[]; badge: string | null }
> = {
  starter: {
    name: "Starter",
    bullets: [{ text: "CRM and ad platform connections" }, { text: "Email support" }],
    badge: null,
  },
  growth: {
    name: "Growth",
    bullets: [
      { text: "Analytics, search and social connections", soon: true },
      { text: "Priority support, same-day replies" },
    ],
    badge: "Popular",
  },
  scale: {
    name: "Scale",
    bullets: [
      { text: "AI assistant for each client, across all their connected accounts", soon: true },
      { text: "Everything in Growth" },
      { text: "Named account manager and onboarding calls" },
    ],
    badge: null,
  },
};

export interface PlanOffer {
  id: VerispendPlanId;
  name: string;
  priceId: string;
  /** Cents per client account per month. */
  unitAmount: number;
  aiRunsIncluded: number;
  maxRunsPerAccount: number | null;
}

/** What the plan page needs. Plain data: crosses the server→client boundary. */
export interface CatalogView {
  /** starter, growth, scale order. */
  plans: PlanOffer[];
  setupFeeWaived: { amount: number } | null;
  testMode: boolean;
}

export interface CardSummary {
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

export type InvoiceStatus = "draft" | "open" | "paid" | "uncollectible" | "void";

/** Everything the Billing page renders. Dates are ISO strings (UTC). */
export interface BillingView {
  testMode: boolean;
  status: BillingStatus;
  plan: { id: VerispendPlanId; name: string; unitAmount: number; aiRunsIncluded: number } | null;
  /** Non-archived client accounts now, from the database. */
  clientAccounts: number;
  /** clientAccounts × unitAmount, in cents; null with no plan. */
  monthlyAmount: number | null;
  trialEnd: string | null;
  /** The 1st the first (or next) bill falls on. */
  nextBillDate: string | null;
  /** Cents; Stripe's preview when available, else clientAccounts × unitAmount. */
  nextBillAmount: number | null;
  cancelAt: string | null;
  card: CardSummary | null;
  setupFeeWaived: { amount: number } | null;
  invoices: Array<{
    id: string;
    number: string | null;
    date: string;
    description: string;
    amount: number;
    status: InvoiceStatus;
    pdfUrl: string | null;
    hostedUrl: string | null;
  }>;
  billedClients: Array<{ name: string; added: string; billedFrom: string; monthly: number | null }>;
  billedClientsTotal: number;
  /** True when Stripe could not be reached: stored values are shown. */
  stripeError: boolean;
  /** A Stripe customer exists in the current mode, so the portal can open. */
  canManage: boolean;
}

export function isPlanId(v: unknown): v is VerispendPlanId {
  return typeof v === "string" && (VERISPEND_PLAN_IDS as readonly string[]).includes(v);
}

export function isBillingStatus(v: unknown): v is BillingStatus {
  return typeof v === "string" && (BILLING_STATUSES as readonly string[]).includes(v);
}

/** "$7", "$1,500", "$0.25"; with { cents: true } "$60.00". */
export function formatUsd(cents: number, opts: { cents?: boolean } = {}): string {
  const dollars = cents / 100;
  const digits = opts.cents || !Number.isInteger(dollars) ? 2 : 0;
  return dollars.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

const DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const SHORT_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });

/** "Dec 1, 2026", UTC. */
export function formatDay(d: string | Date): string {
  return DAY.format(typeof d === "string" ? new Date(d) : d);
}

/** "Dec 1", UTC. */
export function formatShortDay(d: string | Date): string {
  return SHORT_DAY.format(typeof d === "string" ? new Date(d) : d);
}

/** 00:00 UTC on the 1st of the month after the one `d` falls in. */
export function firstOfNextMonthUtc(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
}

/** The first bill after a trial: firstOfNextMonthUtc(trialEnd). */
export function firstBillAfterTrial(trialEnd: Date): Date {
  return firstOfNextMonthUtc(trialEnd);
}

/** "Billed from": the later of the 1st after it was added and the first bill. */
export function billedFrom(addedAt: Date, firstBill: Date | null): Date {
  const next = firstOfNextMonthUtc(addedAt);
  return firstBill && firstBill.getTime() > next.getTime() ? firstBill : next;
}

/** Pill text and tone; an active plan with cancelAt reads "Ends {Dec 31}". */
export function statusPill(
  status: BillingStatus,
  cancelAt: string | null,
): { label: string; tone: "good" | "warn" | "bad" | "neutral" | "accent" } {
  switch (status) {
    case "needs_plan":
      return { label: "No plan yet", tone: "neutral" };
    case "trialing":
      return { label: "Free trial", tone: "accent" };
    case "active":
      return cancelAt ? { label: `Ends ${formatShortDay(cancelAt)}`, tone: "warn" } : { label: "Active", tone: "good" };
    case "past_due":
      return { label: "Past due", tone: "bad" };
    case "unpaid":
      return { label: "Unpaid", tone: "bad" };
    case "paused":
      return { label: "Paused", tone: "warn" };
    case "canceled":
      return { label: "Ended", tone: "neutral" };
    case "incomplete":
      return { label: "Confirming", tone: "warn" };
    case "incomplete_expired":
      return { label: "Not started", tone: "neutral" };
  }
}

/** Plan-page estimate: monthly cents and AI runs for n accounts. */
export function estimate(plan: PlanOffer, accounts: number): { monthly: number; runs: number } {
  const n = Math.max(0, Math.floor(accounts));
  return { monthly: plan.unitAmount * n, runs: plan.aiRunsIncluded * n };
}

/** "1 client account" / "5 client accounts". */
export function clientAccountsLabel(n: number): string {
  return `${n} client account${n === 1 ? "" : "s"}`;
}
