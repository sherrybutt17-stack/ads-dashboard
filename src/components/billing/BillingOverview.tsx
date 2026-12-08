import Link from "next/link";
import { PageTitle } from "@/components/PageTitle";
import { Icon, type IconName } from "@/components/Icon";
import { ManageBillingButton, RefreshButton } from "@/components/billing/BillingButtons";
import { ComingSoon } from "@/components/billing/ComingSoon";
import {
  PLAN_AI_LIVE,
  aiBullet,
  TRIAL,
  clientAccountsLabel,
  firstOfNextMonthUtc,
  formatDay,
  formatShortDay,
  formatUsd,
  statusPill,
  type BillingView,
  type CardSummary,
  type InvoiceStatus,
} from "@/lib/verispend/verispend-shared";
import { PRODUCT_NAME } from "@/lib/brand";

/**
 * The agency's Billing page body: plan, payment method, invoices, and the
 * client accounts it is billed for.
 *
 * Server-safe and props only — no database, no Stripe, no clock. Everything
 * comes in `view` (built by `loadBillingSummary`), and "now" comes down from
 * the page, so the HTML is a pure function of its props and renders the same
 * in a test as on the server. Dates are UTC throughout (`formatDay`).
 *
 * 🔴 Nothing here takes a card. Every card action opens Stripe's own portal
 * through `ManageBillingButton`; the app keeps only brand, last 4 and expiry.
 */

export type BillingWelcome = "buy" | "trial" | "waiting" | null;

type Tone = "good" | "warn" | "bad" | "neutral" | "accent";

const BADGE: Record<Tone, string> = {
  good: "badge badge-good",
  warn: "badge badge-warn",
  bad: "badge badge-bad",
  neutral: "badge badge-neutral",
  accent: "badge badge-accent",
};

const BANNER: Record<Tone, { bg: string; line: string; ink: string }> = {
  good: { bg: "var(--good-bg)", line: "color-mix(in srgb, var(--good-ink) 28%, var(--border))", ink: "var(--good-ink)" },
  accent: { bg: "var(--violet-100)", line: "color-mix(in srgb, var(--violet-600) 26%, var(--border))", ink: "var(--violet-600)" },
  warn: { bg: "var(--warn-bg)", line: "var(--warn-line)", ink: "var(--warn-ink)" },
  bad: { bg: "var(--bad-bg)", line: "var(--bad-line)", ink: "var(--bad-ink)" },
  neutral: { bg: "var(--surface-2)", line: "var(--border)", ink: "var(--text-secondary)" },
};

const INVOICE_PILL: Record<InvoiceStatus, { label: string; tone: Tone }> = {
  paid: { label: "Paid", tone: "good" },
  open: { label: "Due", tone: "warn" },
  uncollectible: { label: "Unpaid", tone: "bad" },
  void: { label: "Void", tone: "neutral" },
  draft: { label: "Draft", tone: "neutral" },
};

const CARD_BRANDS: Record<string, string> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  american_express: "American Express",
  discover: "Discover",
  diners: "Diners Club",
  jcb: "JCB",
  unionpay: "UnionPay",
  cartes_bancaires: "Cartes Bancaires",
  eftpos_au: "eftpos",
  interac: "Interac",
  link: "Link",
};

/** "visa" → "Visa", "cartes_bancaires" → "Cartes Bancaires"; anything unknown is title-cased. */
export function cardBrandLabel(brand: string): string {
  const key = brand.trim().toLowerCase();
  return (
    CARD_BRANDS[key] ??
    (key
      .split(/[_\s-]+/)
      .filter(Boolean)
      .map((w) => w[0].toUpperCase() + w.slice(1))
      .join(" ") ||
      "Card")
  );
}

/** "08/28". */
export function cardExpiry(card: CardSummary): string {
  return `${String(card.expMonth).padStart(2, "0")}/${String(card.expYear).slice(-2)}`;
}

function subtitleFor(agencyName: string): string {
  return `${agencyName}’s plan, payment method and invoices.`;
}

const ROW_LIMIT = 10;

export function BillingOverview({
  view,
  agencyName,
  welcome,
  now,
}: {
  view: BillingView;
  agencyName: string;
  /** Shown once, on the return from starting a plan: `?session_id` applied, `?started=trial`, or still confirming. */
  welcome: BillingWelcome;
  /** ISO time the server rendered at. */
  now: string;
}) {
  // `?started=trial` revisited after the trial has become a plan is no longer news.
  const shown = welcome === "trial" && view.status !== "trialing" ? null : welcome;
  const welcomeBanner = shown ? <WelcomeBanner view={view} welcome={shown} /> : null;
  return (
    <>
      <PageTitle
        title="Billing"
        subtitle={subtitleFor(agencyName)}
        action={
          view.testMode || view.canManage ? (
            <div className="flex flex-wrap items-center gap-2.5">
              {view.testMode && <span className="badge badge-warn">Test mode</span>}
              {view.canManage && <ManageBillingButton label="Manage billing" variant="ghost" align="end" />}
            </div>
          ) : undefined
        }
      />

      {(view.testMode || view.stripeError) && (
        <div className="mb-5 flex flex-col gap-1 text-[12.5px]" style={{ color: "var(--text-muted)" }}>
          {view.testMode && <p>Stripe test mode: no real money moves. Test card 4242 4242 4242 4242.</p>}
          {view.stripeError && (
            <p role="status">Couldn’t reach Stripe just now, so this shows the last details we saved.</p>
          )}
        </div>
      )}

      {/* One message at a time: a welcome supersedes the standing status banner. */}
      {welcomeBanner ?? <StatusBanner view={view} now={now} />}

      {view.status === "needs_plan" ? (
        <NoPlanYet />
      ) : (
        <>
          <div className="mb-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
            <PlanCard view={view} />
            <PaymentCard view={view} />
          </div>
          <HistoryCard view={view} />
          <BilledForCard view={view} now={now} />
        </>
      )}
    </>
  );
}

/** The Suspense fallback while Stripe answers: the same heading, and the shapes of the cards to come. */
export function BillingSkeleton({ agencyName, testMode }: { agencyName: string; testMode: boolean }) {
  return (
    <>
      <PageTitle
        title="Billing"
        subtitle={subtitleFor(agencyName)}
        action={testMode ? <span className="badge badge-warn">Test mode</span> : undefined}
      />
      <div role="status" aria-label="Loading billing details" className="flex flex-col gap-5">
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          <div className="skeleton h-[340px] w-full rounded-[var(--radius-xl)]" />
          <div className="skeleton h-[340px] w-full rounded-[var(--radius-xl)]" />
        </div>
        <div className="skeleton h-[180px] w-full rounded-[var(--radius-xl)]" />
        <div className="skeleton h-[220px] w-full rounded-[var(--radius-xl)]" />
      </div>
    </>
  );
}

/** When the billing summary itself failed: say so, and offer the one thing that helps. */
export function BillingUnavailable({ agencyName, testMode }: { agencyName: string; testMode: boolean }) {
  return (
    <>
      <PageTitle
        title="Billing"
        subtitle={subtitleFor(agencyName)}
        action={testMode ? <span className="badge badge-warn">Test mode</span> : undefined}
      />
      <div
        role="status"
        className="flex flex-col items-center gap-3 rounded-[var(--radius-lg)] border border-dashed p-10 text-center"
        style={{ borderColor: "var(--border-strong)" }}
      >
        <p className="text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
          Billing details couldn’t be loaded just now.
        </p>
        <p className="max-w-[46ch] text-[13px]" style={{ color: "var(--text-secondary)" }}>
          Your plan and your dashboards are not affected. Refresh the page in a minute.
        </p>
        <RefreshButton />
      </div>
    </>
  );
}

function CardTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2
      className="text-[17px] font-semibold tracking-[-0.01em]"
      style={{ color: "var(--section-ink, var(--text-primary))" }}
    >
      {children}
    </h2>
  );
}

function Banner({
  tone,
  icon,
  text,
  actions,
}: {
  tone: Tone;
  icon: IconName;
  text: string;
  actions?: React.ReactNode;
}) {
  const t = BANNER[tone];
  return (
    <div
      role="status"
      className="mb-5 flex flex-col gap-3 rounded-[var(--radius-lg)] p-4 sm:flex-row sm:items-center sm:justify-between sm:px-5"
      style={{ background: t.bg, border: `1px solid ${t.line}` }}
    >
      <div className="flex min-w-0 items-start gap-3">
        <span
          aria-hidden="true"
          className="mt-px grid h-6 w-6 shrink-0 place-items-center rounded-full"
          style={{ background: "var(--card-bg)", color: t.ink }}
        >
          <Icon name={icon} size={14} />
        </span>
        <p className="text-[13.5px] leading-relaxed" style={{ color: "var(--text-primary)" }}>
          {text}
        </p>
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2 pl-9 sm:pl-0">{actions}</div>}
    </div>
  );
}

function ClientsLink({ accounts, primary }: { accounts: number; primary: boolean }) {
  return (
    <Link
      href="/"
      className={
        primary
          ? "btn-lime whitespace-nowrap"
          : "btn-ghost inline-flex h-9 items-center justify-center rounded-[var(--radius-sm)] px-3.5 text-[13px] font-medium whitespace-nowrap"
      }
    >
      {accounts === 0 ? "Add your first client" : "Go to your clients"}
    </Link>
  );
}

function WelcomeBanner({ view, welcome }: { view: BillingView; welcome: Exclude<BillingWelcome, null> }) {
  if (welcome === "waiting") {
    return (
      <Banner
        tone="neutral"
        icon="help"
        text="Stripe is still confirming your details. This page will show your plan in a moment."
        actions={<RefreshButton />}
      />
    );
  }
  if (welcome === "buy") {
    const plan = view.plan ? `Your ${view.plan.name} plan has started.` : "Your plan has started.";
    const bill = view.nextBillDate
      ? ` Your first bill is on ${formatDay(view.nextBillDate)}, for the client accounts you have then.`
      : "";
    return (
      <Banner
        tone="good"
        icon="check"
        text={`${plan} Nothing was charged today.${bill}`}
        actions={<ClientsLink accounts={view.clientAccounts} primary />}
      />
    );
  }
  const runsTo = view.trialEnd ? ` and runs to ${formatDay(view.trialEnd)}` : "";
  const addCard = !view.card && view.canManage;
  return (
    <Banner
      tone="accent"
      icon="check"
      text={`Your ${TRIAL.days}-day free trial has started${runsTo}. Add a card any time so your dashboards don’t pause when it ends.`}
      actions={
        <>
          {addCard && <ManageBillingButton label="Add a card" flow="payment_method_update" variant="primary" />}
          <ClientsLink accounts={view.clientAccounts} primary={!addCard} />
        </>
      }
    />
  );
}

function StatusBanner({ view, now }: { view: BillingView; now: string }) {
  const portal = view.canManage;
  switch (view.status) {
    case "trialing": {
      const ends = view.trialEnd ? formatShortDay(view.trialEnd) : null;
      const head = ends ? `Free trial · ends ${ends}.` : "Free trial.";
      if (!view.card) {
        return (
          <Banner
            tone="warn"
            icon="alert"
            text={`${head} No card on file yet: add one so your dashboards don’t pause${ends ? ` on ${ends}` : " when it ends"}.`}
            actions={
              portal ? <ManageBillingButton label="Add a card" flow="payment_method_update" variant="primary" /> : undefined
            }
          />
        );
      }
      const then = view.plan ? ` Then ${formatUsd(view.plan.unitAmount)} per client account a month, charged on the 1st.` : "";
      const first = view.nextBillDate ? ` Your first bill is on ${formatDay(view.nextBillDate)}.` : "";
      return <Banner tone="accent" icon="check" text={`${head}${then}${first}`} />;
    }
    case "active":
      if (!view.cancelAt) return null;
      return (
        <Banner
          tone="warn"
          icon="alert"
          text={`Your plan ends on ${formatDay(view.cancelAt)}. You can keep it from Manage billing before then.`}
          actions={portal ? <ManageBillingButton label="Manage billing" variant="primary" /> : undefined}
        />
      );
    case "past_due":
    case "unpaid":
      return (
        <Banner
          tone="bad"
          icon="alert"
          text="Your last payment didn’t go through. Update your card to keep your dashboards running."
          actions={
            portal ? <ManageBillingButton label="Update card" flow="payment_method_update" variant="primary" /> : undefined
          }
        />
      );
    case "paused": {
      const ended = view.trialEnd ? ` on ${formatShortDay(view.trialEnd)}` : "";
      // Nothing is ever charged for paused time: the next bill is the 1st after the card goes on.
      const resumeBill = formatDay(view.nextBillDate ?? firstOfNextMonthUtc(new Date(now)));
      return (
        <Banner
          tone="warn"
          icon="alert"
          text={`Your free trial ended${ended} and your dashboards are paused. Add a card to switch them back on. Nothing is charged until ${resumeBill}.`}
          actions={
            portal ? <ManageBillingButton label="Add a card" flow="payment_method_update" variant="primary" /> : undefined
          }
        />
      );
    }
    case "canceled":
      return (
        <Banner
          tone="neutral"
          icon="x"
          text="Your plan has ended. Choose a plan to switch your dashboards back on."
          actions={
            <Link href="/billing/plan" className="btn-lime whitespace-nowrap">
              Choose a plan
            </Link>
          }
        />
      );
    case "incomplete":
      return <Banner tone="warn" icon="alert" text="Stripe is still confirming your payment details." />;
    default:
      return null;
  }
}

function NoPlanYet() {
  return (
    <section className="card mb-5 flex flex-col items-start gap-3 p-6 sm:p-8">
      <CardTitle>No plan yet</CardTitle>
      <p className="max-w-[60ch] text-[13.5px]" style={{ color: "var(--text-secondary)" }}>
        As soon as Stripe confirms your details, your plan, card and invoices show here.
      </p>
      <Link
        href="/billing/plan"
        className="btn-ghost inline-flex h-9 items-center justify-center rounded-[var(--radius-sm)] px-3.5 text-[13px] font-medium"
      >
        See the plans
      </Link>
    </section>
  );
}

function Bullet({ children }: { children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      <Icon name="check" size={14} className="mt-[2px] shrink-0" style={{ color: "var(--accent)" }} />
      <span>{children}</span>
    </li>
  );
}

function PlanCard({ view }: { view: BillingView }) {
  const pill = statusPill(view.status, view.cancelAt);
  const plan = view.plan;
  const n = view.clientAccounts;
  const off = view.status === "paused" || view.status === "canceled";
  const nextInvoice =
    off || !view.nextBillDate
      ? "—"
      : `${formatShortDay(view.nextBillDate)} · ${
          view.nextBillAmount !== null ? formatUsd(view.nextBillAmount, { cents: true }) : "—"
        }`;
  const perAccount = plan
    ? n > 0
      ? `a month · ${clientAccountsLabel(n)} × ${formatUsd(plan.unitAmount)}`
      : "a month · no client accounts yet"
    : null;

  return (
    <section className="card flex flex-col gap-5 p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <CardTitle>{plan ? `Your plan: ${plan.name}` : "Your plan"}</CardTitle>
          <span className={BADGE[pill.tone]}>{pill.label}</span>
        </div>
        {view.canManage && !off && (
          <ManageBillingButton label="Change plan" flow="subscription_update" variant="ghost" align="end" />
        )}
      </div>

      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="tnum text-[34px] leading-none font-semibold tracking-[-0.02em]" style={{ color: "var(--text-primary)" }}>
          {view.monthlyAmount !== null ? formatUsd(view.monthlyAmount) : "—"}
        </span>
        {perAccount && (
          <span className="text-[13px]" style={{ color: "var(--text-muted)" }}>
            {perAccount}
          </span>
        )}
      </p>

      <ul className="flex flex-col gap-2 text-[13px] leading-snug" style={{ color: "var(--text-secondary)" }}>
        <Bullet>Every feature in your plan, any number of ad accounts per client, no seat fees</Bullet>
        {plan && (
          <Bullet>
            {aiBullet(plan).text +
              (plan.id === "scale" && n > 0
                ? ` (${(plan.aiRunsIncluded * n).toLocaleString("en-US")} in total)`
                : "")}
            {!PLAN_AI_LIVE && <ComingSoon />}
          </Bullet>
        )}
        {view.status === "trialing" && (
          <Bullet>
            {`Free trial: up to ${TRIAL.maxClientAccounts} client accounts` +
              (PLAN_AI_LIVE && plan?.id === "scale"
                ? ` and ${TRIAL.askAnswersPerAccount} answers each`
                : "")}
          </Bullet>
        )}
        {view.setupFeeWaived && (
          <Bullet>
            {`Agency setup ${formatUsd(view.setupFeeWaived.amount)}, `}
            <strong className="font-semibold" style={{ color: "var(--good-ink)" }}>
              waived
            </strong>
          </Bullet>
        )}
      </ul>

      <dl
        className="grid grid-cols-1 gap-3 rounded-[var(--radius-sm)] p-3.5 sm:grid-cols-2"
        style={{ background: "var(--surface-2)" }}
      >
        <div>
          <dt className="eyebrow">Next invoice</dt>
          <dd className="tnum mt-1 text-[13.5px] font-medium" style={{ color: "var(--text-primary)" }}>
            {nextInvoice}
          </dd>
        </div>
        <div>
          <dt className="eyebrow">Charged to</dt>
          <dd className="tnum mt-1 text-[13.5px] font-medium" style={{ color: "var(--text-primary)" }}>
            {view.card ? `${cardBrandLabel(view.card.brand)} •• ${view.card.last4}` : "No card yet"}
          </dd>
        </div>
      </dl>

      <p className="text-[12px] leading-relaxed" style={{ color: "var(--text-muted)" }}>
        Add a client any time: it’s billed from your next invoice. Removing one stops billing from the following month.
        Whole months only.
      </p>
    </section>
  );
}

function PaymentCard({ view }: { view: BillingView }) {
  const card = view.card;
  return (
    <section className="card flex flex-col gap-5 p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <CardTitle>Payment method</CardTitle>
        {view.canManage && (
          <ManageBillingButton
            label={card ? "Change card" : "Add a card"}
            flow="payment_method_update"
            variant="ghost"
            align="end"
          />
        )}
      </div>

      {card ? (
        <div
          className="flex min-h-[156px] w-full max-w-[360px] flex-col justify-between gap-5 rounded-[var(--radius)] p-4 sm:p-5"
          style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}
        >
          <div className="flex items-center justify-between gap-3">
            <span className="badge badge-neutral uppercase">{cardBrandLabel(card.brand)}</span>
            <Icon name="card" size={20} style={{ color: "var(--text-muted)" }} />
          </div>
          <p className="tnum text-[17px] font-medium tracking-[0.08em]" style={{ color: "var(--text-primary)" }}>
            {`•••• •••• •••• ${card.last4}`}
          </p>
          <p className="text-[12.5px]" style={{ color: "var(--text-muted)" }}>
            {`Expires ${cardExpiry(card)}`}
          </p>
        </div>
      ) : (
        <div
          className="flex min-h-[156px] w-full max-w-[360px] flex-col items-center justify-center gap-2 rounded-[var(--radius)] border border-dashed p-5 text-center"
          style={{ borderColor: "var(--border-strong)" }}
        >
          <Icon name="card" size={22} style={{ color: "var(--text-muted)" }} />
          <p className="text-[13px]" style={{ color: "var(--text-secondary)" }}>
            No card on file.
          </p>
        </div>
      )}

      <p className="mt-auto text-[12px] leading-relaxed" style={{ color: "var(--text-muted)" }}>
        Cards are entered on Stripe’s secure page. {PRODUCT_NAME} keeps only the brand, last 4 digits and expiry.
      </p>
    </section>
  );
}

function Th({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return <th className={`eyebrow px-3 py-2.5 whitespace-nowrap ${right ? "text-right" : "text-left"}`}>{children}</th>;
}

function HistoryCard({ view }: { view: BillingView }) {
  return (
    <section className="card mb-5 overflow-hidden pb-2">
      <div className="px-5 pt-5 pb-4 sm:px-6">
        <CardTitle>Billing history</CardTitle>
        <p className="mt-0.5 text-[12.5px]" style={{ color: "var(--text-muted)" }}>
          All amounts in USD
        </p>
      </div>
      {view.invoices.length === 0 ? (
        <p className="px-5 pb-4 text-[13px] sm:px-6" style={{ color: "var(--text-secondary)" }}>
          {view.nextBillDate
            ? `No invoices yet. Your first one arrives on ${formatShortDay(view.nextBillDate)}.`
            : "No invoices yet."}
        </p>
      ) : (
        <div className="table-scroll px-2 sm:px-3">
          <table className="w-full min-w-[720px] text-[13px]">
            <thead>
              <tr style={{ borderBottom: "1px solid var(--border-strong)" }}>
                <Th>Date</Th>
                <Th>Invoice</Th>
                <Th>Description</Th>
                <Th right>Amount</Th>
                <Th>Status</Th>
                <Th right>
                  <span className="sr-only">Download</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {view.invoices.map((inv, i) => {
                const pill = INVOICE_PILL[inv.status] ?? { label: inv.status, tone: "neutral" as const };
                const href = inv.pdfUrl ?? inv.hostedUrl;
                return (
                  <tr
                    key={inv.id}
                    style={i < view.invoices.length - 1 ? { borderBottom: "1px solid var(--border)" } : undefined}
                  >
                    <td className="tnum px-3 py-3 whitespace-nowrap" style={{ color: "var(--text-secondary)" }}>
                      {formatDay(inv.date)}
                    </td>
                    <td className="tnum px-3 py-3 whitespace-nowrap" style={{ color: "var(--text-secondary)" }}>
                      {inv.number ?? "—"}
                    </td>
                    <td className="px-3 py-3" style={{ color: "var(--text-primary)" }}>
                      {inv.description}
                    </td>
                    <td className="tnum px-3 py-3 text-right font-medium whitespace-nowrap" style={{ color: "var(--text-primary)" }}>
                      {formatUsd(inv.amount, { cents: true })}
                    </td>
                    <td className="px-3 py-3">
                      <span className={BADGE[pill.tone]}>{pill.label}</span>
                    </td>
                    <td className="px-3 py-3 text-right whitespace-nowrap">
                      {href && (
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[12.5px] font-semibold"
                          style={{ color: "var(--accent)" }}
                        >
                          {inv.pdfUrl ? "PDF" : "View"}
                        </a>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function BilledForCard({ view, now }: { view: BillingView; now: string }) {
  const total = view.billedClientsTotal;
  const rows = view.billedClients.slice(0, ROW_LIMIT);
  const newest = rows[0];
  const at = new Date(now);
  const added = newest ? new Date(newest.added) : null;
  const addedThisMonth =
    added !== null && added.getUTCFullYear() === at.getUTCFullYear() && added.getUTCMonth() === at.getUTCMonth();
  const sub =
    total === 0
      ? "No client accounts on your next invoice yet"
      : `${clientAccountsLabel(total)} on your next invoice${
          addedThisMonth && newest ? `, including ${newest.name}, added ${formatShortDay(newest.added)}` : ""
        }`;

  return (
    <section className="card mb-5 overflow-hidden">
      <div className="px-5 pt-5 pb-4 sm:px-6">
        <CardTitle>What you’re billed for</CardTitle>
        <p className="mt-0.5 text-[12.5px]" style={{ color: "var(--text-muted)" }}>
          {sub}
        </p>
      </div>
      {rows.length === 0 ? (
        <p className="px-5 text-[13px] sm:px-6" style={{ color: "var(--text-secondary)" }}>
          No client accounts yet. Add your first client from{" "}
          <Link href="/" className="font-semibold" style={{ color: "var(--accent)" }}>
            Clients
          </Link>
          .
        </p>
      ) : (
        <>
          <div className="table-scroll px-2 sm:px-3">
            <table className="w-full min-w-[560px] text-[13px]">
              <thead>
                <tr style={{ borderBottom: "1px solid var(--border-strong)" }}>
                  <Th>Client account</Th>
                  <Th>Added</Th>
                  <Th>Billed from</Th>
                  <Th right>Monthly</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr
                    key={`${r.name}-${r.added}-${i}`}
                    style={i < rows.length - 1 ? { borderBottom: "1px solid var(--border)" } : undefined}
                  >
                    <td className="px-3 py-3 font-medium" style={{ color: "var(--text-primary)" }}>
                      {r.name}
                    </td>
                    <td className="tnum px-3 py-3 whitespace-nowrap" style={{ color: "var(--text-secondary)" }}>
                      {formatDay(r.added)}
                    </td>
                    <td className="tnum px-3 py-3 whitespace-nowrap" style={{ color: "var(--text-secondary)" }}>
                      {formatDay(r.billedFrom)}
                    </td>
                    <td className="tnum px-3 py-3 text-right font-medium whitespace-nowrap" style={{ color: "var(--text-primary)" }}>
                      {r.monthly !== null ? formatUsd(r.monthly) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {total > rows.length && (
            <div className="px-5 pt-3 sm:px-6">
              <Link href="/" className="text-[13px] font-semibold" style={{ color: "var(--accent)" }}>
                {`See all ${total} in Clients`}
              </Link>
            </div>
          )}
        </>
      )}
      <p className="px-5 pt-3 pb-5 text-[12px] sm:px-6" style={{ color: "var(--text-muted)" }}>
        An archived client stops being billed from the month after it’s archived. Its history is kept.
      </p>
    </section>
  );
}
