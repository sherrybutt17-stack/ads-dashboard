/**
 * Verispend billing: everything the Billing page shows, in one plain object.
 *
 * Stripe is asked for the live picture (the subscription, re-read and written
 * back to the row, with its quantity synced; the next invoice's preview; the
 * last 12 invoices; the plan catalog), all at once and bounded together to
 * 4 seconds. Whatever has not answered by then — or failed — is replaced by
 * what the row last stored, and `stripeError` says so on the page. The client
 * accounts always come from the database.
 */
import { verispendMode, verispendTestMode } from "./config";
import {
  PLAN_COPY,
  billedFrom,
  firstBillAfterTrial,
  firstOfNextMonthUtc,
  isBillingStatus,
  isPlanId,
  type BillingStatus,
  type BillingView,
  type CardSummary,
  type InvoiceStatus,
  type VerispendPlanId,
} from "./verispend-shared";
import { getAgencyBilling, listBillableClients, type AgencyBillingRow } from "./store";
import { effectiveStatus } from "./access";
import { invoiceDescription, listInvoices, previewNextInvoice } from "./billing-ops";
import { loadCatalog, type VerispendCatalog } from "./catalog";
import { refreshAgencyFromStripe, rowInMode } from "./sync";
import type { VsInvoice } from "./stripe";

/** The whole Stripe part of the page, together. */
const STRIPE_BUDGET_MS = 4_000;

/** "What you're billed for" lists this many, then links to the rest. */
const BILLED_CLIENTS_SHOWN = 10;

const INVOICES_SHOWN = 12;

/**
 * AI runs per plan when the catalog cannot be read. Mirrors the product
 * metadata the setup script writes (`ai_runs_included`); Stripe's value wins
 * whenever it is reachable.
 */
const FALLBACK_AI_RUNS: Record<VerispendPlanId, number> = { starter: 10, growth: 40, scale: 100 };

/** A Stripe preview is worth asking for only while the subscription is invoicing. */
const PREVIEW_STATUSES: ReadonlySet<string> = new Set(["active", "past_due", "unpaid"]);

const INVOICE_STATUSES: ReadonlySet<string> = new Set(["draft", "open", "paid", "uncollectible", "void"]);

type Box<T> = { state: "pending" | "ok" | "failed"; value?: T };

/**
 * A call whose result can be read after a race, whether or not it won it. Run
 * inside a promise, so even a synchronous throw lands in the box.
 */
function track<T>(label: string, run: () => Promise<T>): { box: Box<T>; settled: Promise<void> } {
  const box: Box<T> = { state: "pending" };
  const settled = Promise.resolve().then(run).then(
    (value) => {
      box.state = "ok";
      box.value = value;
    },
    (err) => {
      box.state = "failed";
      console.error(`[verispend] billing summary: ${label} failed:`, err);
    },
  );
  return { box, settled };
}

const iso = (d: Date | string | null | undefined): string | null =>
  d === null || d === undefined ? null : (d instanceof Date ? d : new Date(d)).toISOString();

const asDate = (d: Date | string): Date => (d instanceof Date ? d : new Date(d));

function cardOf(row: AgencyBillingRow): CardSummary | null {
  if (!row.cardBrand || !row.cardLast4 || !row.cardExpMonth || !row.cardExpYear) return null;
  return { brand: row.cardBrand, last4: row.cardLast4, expMonth: row.cardExpMonth, expYear: row.cardExpYear };
}

/**
 * The 1st the agency's first bill fell (or falls) on: after a trial, the 1st
 * after it ended; otherwise the 1st after the plan started. Read from the
 * trial end whenever the subscription had one — Stripe keeps `trial_end` after
 * the trial converts, so this stays right once the plan is active.
 */
function firstBillOf(row: AgencyBillingRow): Date | null {
  if (row.trialEnd) return firstBillAfterTrial(asDate(row.trialEnd));
  if (row.planStartedAt) return firstOfNextMonthUtc(asDate(row.planStartedAt));
  return null;
}

/**
 * Everything the Billing page renders for this agency. Throws only when the
 * agency has no `agency_billing` row (the page checks that before calling) or
 * the client list cannot be read from the database.
 */
export async function loadBillingSummary(agencyId: string, opts: { now?: Date } = {}): Promise<BillingView> {
  const now = opts.now ?? new Date();
  const mode = verispendMode();
  const stored = await getAgencyBilling(agencyId);
  if (!stored) throw new Error(`No agency_billing row for agency ${agencyId}`);
  const inMode = mode !== null && rowInMode(stored, mode);

  const catalog = track("catalog", () => loadCatalog());
  const refresh = track("refresh", async () => {
    const row =
      inMode && stored.stripeSubscriptionId
        ? ((await refreshAgencyFromStripe(agencyId, { syncQuantity: true })) ?? stored)
        : stored;
    const preview =
      inMode && row.stripeSubscriptionId && PREVIEW_STATUSES.has(row.status)
        ? await previewNextInvoice(row.stripeSubscriptionId)
        : null;
    return { row, preview };
  });
  const invoices = track("invoices", async (): Promise<VsInvoice[]> =>
    inMode && stored.stripeCustomerId ? listInvoices(stored.stripeCustomerId, INVOICES_SHOWN) : [],
  );
  // The database part: not raced, and its errors are the page's (rethrown by the await below;
  // the no-op handler only keeps a failure during the race from reading as unhandled).
  const billedP = listBillableClients(agencyId, BILLED_CLIENTS_SHOWN);
  billedP.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, STRIPE_BUDGET_MS);
  });
  try {
    await Promise.race([Promise.all([catalog.settled, refresh.settled, invoices.settled]), timedOut]);
  } finally {
    clearTimeout(timer);
  }
  const billed = await billedP;

  const stripeError = [catalog.box, refresh.box, invoices.box].some((b) => b.state !== "ok");
  const row = refresh.box.state === "ok" ? refresh.box.value!.row : stored;
  const preview = refresh.box.state === "ok" ? refresh.box.value!.preview : null;
  const cat: VerispendCatalog | null = catalog.box.state === "ok" ? catalog.box.value! : null;

  const status: BillingStatus = mode
    ? effectiveStatus(row, mode)
    : isBillingStatus(row.status)
      ? row.status
      : "needs_plan";

  const planId = status !== "needs_plan" && isPlanId(row.plan) ? row.plan : null;
  const offer = planId && cat ? cat.plans[planId] : null;
  const plan = planId
    ? {
        id: planId,
        name: offer?.name ?? PLAN_COPY[planId].name,
        // As on the subscription (an older price stays until it is moved), else today's.
        unitAmount: row.unitAmount ?? offer?.unitAmount ?? 0,
        aiRunsIncluded: offer?.aiRunsIncluded ?? FALLBACK_AI_RUNS[planId],
      }
    : null;

  const clientAccounts = billed.total;
  const monthlyAmount = plan ? clientAccounts * plan.unitAmount : null;

  let nextBillDate: Date | null = null;
  let nextBillAmount: number | null = null;
  if (status === "trialing") {
    nextBillDate = row.trialEnd ? firstBillAfterTrial(asDate(row.trialEnd)) : null;
    nextBillAmount = monthlyAmount;
  } else if (PREVIEW_STATUSES.has(status)) {
    nextBillDate = row.currentPeriodEnd ? asDate(row.currentPeriodEnd) : null;
    nextBillAmount = preview ? preview.amount_due : monthlyAmount;
  } else if (status === "paused") {
    // Nothing is charged for paused time: once resumed, the next bill is the next 1st.
    const trialEnd = row.trialEnd ? asDate(row.trialEnd) : null;
    nextBillDate = firstOfNextMonthUtc(trialEnd && trialEnd > now ? trialEnd : now);
  }
  // A plan set to end before its next bill has no next bill.
  if (row.cancelAt && nextBillDate && asDate(row.cancelAt).getTime() <= nextBillDate.getTime()) {
    nextBillDate = null;
    nextBillAmount = null;
  }

  const firstBill = firstBillOf(row);
  const setupFeeProductId = cat?.setupFee?.productId ?? null;

  return {
    testMode: verispendTestMode(),
    status,
    plan,
    clientAccounts,
    monthlyAmount,
    trialEnd: iso(row.trialEnd),
    nextBillDate: iso(nextBillDate),
    nextBillAmount,
    cancelAt: iso(row.cancelAt),
    card: cardOf(row),
    setupFeeWaived: cat?.setupFee ? { amount: cat.setupFee.amount } : null,
    invoices: (invoices.box.state === "ok" ? (invoices.box.value ?? []) : []).map((inv) => ({
      id: inv.id,
      number: inv.number,
      date: new Date(inv.created * 1000).toISOString(),
      description: invoiceDescription(inv, setupFeeProductId),
      amount: inv.total,
      status: (inv.status && INVOICE_STATUSES.has(inv.status) ? inv.status : "draft") as InvoiceStatus,
      pdfUrl: inv.invoice_pdf,
      hostedUrl: inv.hosted_invoice_url,
    })),
    billedClients: billed.rows.map((c) => {
      const added = asDate(c.createdAt);
      return {
        name: c.name,
        added: added.toISOString(),
        billedFrom: billedFrom(added, firstBill).toISOString(),
        monthly: plan?.unitAmount ?? null,
      };
    }),
    billedClientsTotal: billed.total,
    stripeError,
    canManage: Boolean(row.stripeCustomerId) && mode !== null && rowInMode(row, mode),
  };
}
