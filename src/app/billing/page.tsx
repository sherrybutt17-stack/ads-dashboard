import { Suspense } from "react";
import { redirect } from "next/navigation";
import { getSessionUser, isAgencyOperator } from "@/lib/auth";
import { mayRunOwnAgency } from "@/lib/user-access";
import { getAgencySettings } from "@/lib/branding-store";
import { AgencyShell } from "@/components/AgencyShell";
import {
  BillingOverview,
  BillingSkeleton,
  BillingUnavailable,
  type BillingWelcome,
} from "@/components/billing/BillingOverview";
import { billingGateForSession } from "@/lib/verispend/access";
import { getAgencyBilling } from "@/lib/verispend/store";
import { loadBillingSummary } from "@/lib/verispend/summary";
import { applyCheckoutSession } from "@/lib/verispend/sync";
import { verispendMode, verispendTestMode } from "@/lib/verispend/config";
import type { BillingView } from "@/lib/verispend/verispend-shared";

export const dynamic = "force-dynamic";

/** Only a Stripe Checkout session id from the URL is ever passed on to Stripe. */
const CHECKOUT_SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]+$/;
/** How long the return from Checkout waits on Stripe before saying "still confirming". */
const APPLY_TIMEOUT_MS = 5_000;

/**
 * The agency's Billing page: plan, payment method, invoices, and the client
 * accounts it is billed for.
 *
 * 🔴 Only for an agency on the self-serve (Verispend) plans. Every agency that
 * existed before them has no billing row, reads "exempt", and is sent home —
 * the sidebar never offers them this page either (`AgencyShell`). Platform
 * logins never reach it: Growth Guild has no row, and the role check below
 * refuses them first.
 *
 * Stripe Checkout returns here with `?session_id=…`; a started trial with
 * `?started=trial`. The Stripe-dependent body streams in behind a skeleton.
 */
export default async function BillingPage({
  searchParams,
}: {
  searchParams: Promise<{ session_id?: string | string[]; started?: string | string[] }>;
}) {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) redirect("/");
  // The same guards as Settings: a platform role without home.manage goes to Team & roles.
  if (!mayRunOwnAgency(session)) redirect("/team");
  if (session!.role !== "agency" || !session!.agencyId) redirect("/");
  const agencyId = session!.agencyId;

  const sp = await searchParams;
  let welcome: BillingWelcome = sp.started === "trial" ? "trial" : null;
  const checkoutId =
    typeof sp.session_id === "string" && CHECKOUT_SESSION_ID.test(sp.session_id) ? sp.session_id : null;
  if (checkoutId) {
    const outcome = await applyReturnedCheckout(agencyId, checkoutId);
    if (outcome === "applied") welcome = "buy";
    else if (outcome === "pending") welcome = "waiting";
  }

  /*
   * Read AFTER the checkout above is applied. The gate is cached for the
   * request and the sidebar reads the same answer, so the first read has to
   * be the fresh one.
   */
  const gate = await billingGateForSession(session);
  if (gate.kind === "exempt") redirect("/");
  if (gate.kind === "needs_plan" && welcome !== "waiting") redirect("/billing/plan");
  // Stripe was slow to answer this page, but the webhook had already started the plan.
  if (welcome === "waiting" && gate.kind === "ok" && gate.status === "active") welcome = "buy";

  const agencyName = (await getAgencySettings(agencyId)).agencyName ?? "Your agency";
  const testMode = verispendTestMode();
  // "Now" comes down from here, so dates and "this month" are the server's, in UTC.
  const now = new Date().toISOString();

  return (
    <AgencyShell session={session} brandName={agencyName}>
      <main className="mx-auto w-full max-w-[1100px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        {gate.kind === "needs_plan" ? (
          // Paid, and Stripe is still confirming: there is nothing to ask Stripe for yet.
          <BillingOverview view={pendingView(testMode)} agencyName={agencyName} welcome="waiting" now={now} />
        ) : (
          <Suspense fallback={<BillingSkeleton agencyName={agencyName} testMode={testMode} />}>
            <BillingBody agencyId={agencyId} agencyName={agencyName} welcome={welcome} now={now} testMode={testMode} />
          </Suspense>
        )}
      </main>
    </AgencyShell>
  );
}

/** The part that waits on Stripe (bounded inside `loadBillingSummary`), streamed behind the skeleton. */
async function BillingBody({
  agencyId,
  agencyName,
  welcome,
  now,
  testMode,
}: {
  agencyId: string;
  agencyName: string;
  welcome: BillingWelcome;
  now: string;
  testMode: boolean;
}) {
  const view = await loadBillingSummary(agencyId, { now: new Date(now) }).catch((err: unknown) => {
    console.error("[billing] the billing summary failed:", err instanceof Error ? err.message : err);
    return null;
  });
  if (!view) return <BillingUnavailable agencyName={agencyName} testMode={testMode} />;
  return <BillingOverview view={view} agencyName={agencyName} welcome={welcome} now={now} />;
}

/**
 * The return from Stripe Checkout. The webhook usually gets there first; this
 * makes the page right even when it has not. `applyCheckoutSession` applies
 * only a session that names this agency (client_reference_id and metadata);
 * a session from the other Stripe mode is never sent at all.
 */
async function applyReturnedCheckout(agencyId: string, sessionId: string): Promise<"applied" | "pending" | "ignored"> {
  const mode = verispendMode();
  if (!mode || !sessionId.startsWith(`cs_${mode}_`)) return "ignored";
  // No billing row: not on the self-serve plans. Nothing to apply, and no Stripe call.
  if (!(await getAgencyBilling(agencyId))) return "ignored";
  try {
    const outcome = await withTimeout(applyCheckoutSession(agencyId, sessionId), APPLY_TIMEOUT_MS);
    if (outcome === "applied") return "applied";
    if (outcome === "mismatch") return "ignored";
    // Not complete yet, or Stripe slower than this page: the webhook finishes it.
    return "pending";
  } catch (err) {
    console.error("[billing] applying the returned checkout failed:", err instanceof Error ? err.message : err);
    return "pending";
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** What the page shows while Stripe confirms a checkout: no plan yet, nothing fetched. */
function pendingView(testMode: boolean): BillingView {
  return {
    testMode,
    status: "needs_plan",
    plan: null,
    clientAccounts: 0,
    monthlyAmount: null,
    trialEnd: null,
    nextBillDate: null,
    nextBillAmount: null,
    cancelAt: null,
    card: null,
    setupFeeWaived: null,
    invoices: [],
    billedClients: [],
    billedClientsTotal: 0,
    stripeError: false,
    canManage: false,
  };
}
