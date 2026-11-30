import Link from "next/link";
import { redirect } from "next/navigation";
import { getSessionUser, isAgencyOperator } from "@/lib/auth";
import type { SessionPayload } from "@/lib/session";
import { mayRunOwnAgency } from "@/lib/user-access";
import { getAgencySettings } from "@/lib/branding-store";
import { AppShell } from "@/components/AppShell";
import { Icon } from "@/components/Icon";
import { SignOut } from "@/components/SignOut";
import { ThemeToggle } from "@/components/ThemeToggle";
import { PlanPicker } from "@/components/billing/PlanPicker";
import { billingGateForSession, readBillingGate } from "@/lib/verispend/access";
import { billableClientCount } from "@/lib/verispend/store";
import { loadCatalog, toCatalogView } from "@/lib/verispend/catalog";
import { applyCheckoutSession } from "@/lib/verispend/sync";
import { verispendMode, verispendTestMode } from "@/lib/verispend/config";
import { firstOfNextMonthUtc, type CatalogView } from "@/lib/verispend/verispend-shared";

export const dynamic = "force-dynamic";

/** How long this page waits on Stripe to confirm a finished Checkout before showing the plans anyway. */
const APPLY_TIMEOUT_MS = 5_000;
/** Where the estimate starts for an agency with no client accounts yet. */
const STARTER_ESTIMATE = 5;

/**
 * Choose a plan: the step after sign-up for an agency on the self-serve
 * (Verispend) plans, and the way back in after a plan has ended.
 *
 * A standalone step on the bare frame — no sidebar to wander off to before a
 * plan exists. The header carries the agency's name, a way to ask which plan,
 * and Sign out.
 *
 * 🔴 Every agency that existed before these plans has no billing row, reads
 * "exempt", and is sent home: this page never shows to Reflexion, Growth
 * Guild or the test agencies.
 */
export default async function ChoosePlanPage({
  searchParams,
}: {
  searchParams: Promise<{ canceled?: string | string[] }>;
}) {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) redirect("/");
  // The same guards as Settings: a platform role without home.manage goes to Team & roles.
  if (!mayRunOwnAgency(session)) redirect("/team");
  if (session!.role !== "agency" || !session!.agencyId) redirect("/");
  const agencyId = session!.agencyId;

  const gate = await billingGateForSession(session);
  // Not on the self-serve plans: there is nothing to choose.
  if (gate.kind === "exempt") redirect("/");
  // A plan is running, or a paused trial that only needs a card: Billing is the page for both.
  if (gate.kind === "ok" || (gate.kind === "blocked" && gate.status === "paused")) redirect("/billing");
  // Paid on Stripe's page while the webhook is still on its way: apply it, and go on to Billing.
  if (gate.kind === "needs_plan" && (await checkoutAlreadyPaid(session, agencyId, gate.row.lastCheckoutSessionId))) {
    redirect("/billing");
  }

  const sp = await searchParams;
  const canceledCheckout = sp.canceled === "1";
  // Only `canceled` is left of "blocked" here: the plan ran out.
  const ended = gate.kind === "blocked";
  const trialAvailable = gate.kind === "needs_plan" && gate.trialAvailable;
  const testMode = verispendTestMode();

  const [catalog, settings, accounts] = await Promise.all([
    catalogFromStripe(testMode),
    getAgencySettings(agencyId),
    billableClientCount(agencyId).catch(() => 0),
  ]);
  const agencyName = settings.agencyName ?? "Your agency";

  return (
    <AppShell>
      {/* `.glass-bar` owns the bottom hairline, as on the OAuth result screen. */}
      <header className="glass-bar sticky top-0 z-20">
        <div className="mx-auto flex w-full max-w-[1040px] items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              aria-hidden="true"
              className="grid h-8 w-8 shrink-0 place-items-center rounded-[var(--radius-sm)] text-[13px] font-bold text-white"
              style={{ background: "var(--g-primary)", boxShadow: "var(--shadow-violet)" }}
            >
              ◆
            </span>
            <span className="truncate text-[15px] font-semibold tracking-[-0.01em]" style={{ color: "var(--text-primary)" }}>
              {agencyName}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2 sm:gap-3">
            <Link href="/support/new" className="text-[13px] font-medium whitespace-nowrap" style={{ color: "var(--text-secondary)" }}>
              <span className="hidden md:inline">Not sure which plan? </span>
              <span style={{ color: "var(--accent)" }}>Talk to us</span>
            </Link>
            <SignOut />
            <ThemeToggle />
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1040px] px-4 pt-8 pb-14 sm:px-6 lg:pt-10">
        <Stepper />

        <div className="mt-5 flex flex-wrap items-center gap-3">
          <h1
            className="text-[26px] leading-tight font-semibold tracking-[-0.02em] sm:text-[30px]"
            style={{ color: "var(--text-primary)" }}
          >
            Choose a plan
          </h1>
          {testMode && <span className="badge badge-warn">Test mode</span>}
        </div>

        <p className="mt-2 max-w-[68ch] text-[14px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
          Priced per client account, each month. Every plan includes any number of ad accounts per client and no seat
          fees. Plans differ in connections, AI runs and support.
        </p>

        {testMode && (
          <p className="mt-2 text-[12.5px]" style={{ color: "var(--text-muted)" }}>
            Stripe test mode: no real money moves. Pay with the test card 4242 4242 4242 4242, any future expiry date and
            any CVC.
          </p>
        )}

        {(canceledCheckout || ended) && (
          <div className="mt-5 flex flex-col gap-2">
            {canceledCheckout && <Note>Checkout was cancelled. Nothing was charged. Pick a plan when you’re ready.</Note>}
            {ended && <Note>Your previous plan has ended. Choose a plan to switch your dashboards back on.</Note>}
          </div>
        )}

        <div className="mt-7">
          {catalog ? (
            <PlanPicker
              catalog={catalog}
              defaultAccounts={accounts > 0 ? accounts : STARTER_ESTIMATE}
              trialAvailable={trialAvailable}
              canceledCheckout={canceledCheckout}
              firstBillDate={firstOfNextMonthUtc(new Date()).toISOString()}
            />
          ) : (
            <div
              role="status"
              className="rounded-[var(--radius-lg)] border border-dashed p-10 text-center"
              style={{ borderColor: "var(--border-strong)" }}
            >
              <p className="text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
                Plans couldn’t be loaded from Stripe just now.
              </p>
              <p className="mt-1 text-[13px]" style={{ color: "var(--text-secondary)" }}>
                Refresh the page in a minute.
              </p>
            </div>
          )}
        </div>
      </main>
    </AppShell>
  );
}

/** Account done, Plan here, Payment next. */
function Stepper() {
  return (
    <ol aria-label="Sign-up steps" className="flex flex-wrap items-center gap-2">
      <li className="badge badge-good">
        <Icon name="check" size={12} />
        Account<span className="sr-only">, done</span>
      </li>
      <li aria-hidden="true" className="h-px w-6" style={{ background: "var(--border-strong)" }} />
      <li className="badge badge-accent" aria-current="step">
        2 Plan
      </li>
      <li aria-hidden="true" className="h-px w-6" style={{ background: "var(--border-strong)" }} />
      <li className="badge badge-neutral">3 Payment</li>
    </ol>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <p
      role="status"
      className="rounded-[var(--radius-sm)] p-3 text-[13px]"
      style={{ background: "var(--surface-2)", color: "var(--text-secondary)" }}
    >
      {children}
    </p>
  );
}

/** Plans and prices from Stripe (cached there for ten minutes), or null when Stripe could not say. */
async function catalogFromStripe(testMode: boolean): Promise<CatalogView | null> {
  try {
    const view = toCatalogView(await loadCatalog(), testMode);
    return view.plans.length > 0 ? view : null;
  } catch (err) {
    console.error("[billing/plan] the plans could not be loaded:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * True when the agency's last Checkout was in fact paid, so it belongs on
 * Billing rather than here. Only a session in the key's own mode is asked
 * about, and only `applyCheckoutSession` decides it is this agency's.
 *
 * 🔴 The re-read is uncached and must show a running plan. A session can apply
 * yet leave the agency still needing a plan (an expired first payment); going
 * to Billing then would send it straight back here, forever.
 */
async function checkoutAlreadyPaid(
  session: SessionPayload | null,
  agencyId: string,
  sessionId: string | null,
): Promise<boolean> {
  const mode = verispendMode();
  if (!sessionId || !mode || !sessionId.startsWith(`cs_${mode}_`)) return false;
  try {
    const outcome = await withTimeout(applyCheckoutSession(agencyId, sessionId), APPLY_TIMEOUT_MS);
    if (outcome !== "applied") return false;
    const after = (await readBillingGate(session)).kind;
    return after === "ok" || after === "blocked";
  } catch (err) {
    console.error("[billing/plan] checking the last checkout failed:", err instanceof Error ? err.message : err);
    return false;
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
