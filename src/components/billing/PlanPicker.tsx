"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "@/components/Icon";
import { ComingSoon } from "@/components/billing/ComingSoon";
import {
  PLAN_AI_LIVE,
  aiBullet,
  DEFAULT_PLAN,
  PLAN_COPY,
  TRIAL,
  estimate,
  formatDay,
  formatUsd,
  type CatalogView,
  type PlanBullet,
  type PlanOffer,
  type StartMode,
  type VerispendPlanId,
} from "@/lib/verispend/verispend-shared";
import { PRODUCT_NAME } from "@/lib/brand";

/**
 * The plan step of sign-up: three plan tiles, an estimate the agency can
 * adjust, and how to start — a free trial with no card, or buy now.
 *
 * 🔴 No card is typed here. "Start free trial" creates the trial on the server
 * and comes back to Billing; "Continue to payment" asks the server for a
 * Stripe Checkout page and hands the browser to it. Prices and Scale's answers come
 * from Stripe (`catalog`); only the words come from `PLAN_COPY`.
 *
 * Plain data in, nothing callable (client-boundary); components out only
 * (rsc-boundary). The only Verispend module a browser file may import is
 * `verispend-shared`.
 */

const MIN_ACCOUNTS = 1;
const MAX_ACCOUNTS = 999;

function clampAccounts(n: number): number {
  if (!Number.isFinite(n)) return MIN_ACCOUNTS;
  return Math.min(MAX_ACCOUNTS, Math.max(MIN_ACCOUNTS, Math.round(n)));
}

/** The plan's display name: the product copy, so a renamed Stripe product never leaks in. */
function planName(p: PlanOffer): string {
  return PLAN_COPY[p.id]?.name ?? p.name;
}

export function PlanPicker({
  catalog,
  defaultAccounts,
  trialAvailable,
  canceledCheckout,
  firstBillDate,
}: {
  catalog: CatalogView;
  /** The agency's own non-archived client accounts, or a sensible 5 when it has none yet. */
  defaultAccounts: number;
  /** False once the trial has been used: the option is not offered at all. */
  trialAvailable: boolean;
  /** Back from a cancelled Checkout: they had chosen Buy now, so it stays chosen. */
  canceledCheckout: boolean;
  /** ISO date of the next 1st, 00:00 UTC — the first bill when buying today. */
  firstBillDate: string;
}) {
  const router = useRouter();
  const plans = catalog.plans;
  const [planId, setPlanId] = useState<VerispendPlanId>(
    plans.some((p) => p.id === DEFAULT_PLAN) ? DEFAULT_PLAN : plans[0].id,
  );
  const [chosenMode, setMode] = useState<StartMode>(trialAvailable && !canceledCheckout ? "trial" : "buy");
  const mode: StartMode = trialAvailable ? chosenMode : "buy";
  const [accounts, setAccounts] = useState(() => clampAccounts(defaultAccounts));
  // What the field shows while it is being typed in; `accounts` only ever holds a valid number.
  const [draft, setDraft] = useState(() => String(clampAccounts(defaultAccounts)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A double click must not start two trials or open two Checkouts.
  const starting = useRef(false);

  // Back from Stripe with the browser's Back button: the page can come back
  // from the back/forward cache still saying "Opening secure checkout…".
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      starting.current = false;
      setBusy(false);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  const plan = plans.find((p) => p.id === planId) ?? plans[0];
  const name = planName(plan);
  const est = estimate(plan, accounts);
  const setupFee = catalog.setupFeeWaived;

  function setCount(n: number) {
    const v = clampAccounts(n);
    setAccounts(v);
    setDraft(String(v));
  }

  function onType(value: string) {
    const digits = value.replace(/\D/g, "").slice(0, 3);
    setDraft(digits);
    const n = Number.parseInt(digits, 10);
    if (n >= MIN_ACCOUNTS) setAccounts(clampAccounts(n));
  }

  async function start() {
    if (starting.current) return;
    starting.current = true;
    setBusy(true);
    setError(null);
    const failed = (why: string) => {
      starting.current = false;
      setBusy(false);
      setError(why);
    };
    const trial = mode === "trial";
    let res: Response;
    let data: { redirect?: unknown; url?: unknown; error?: unknown };
    try {
      res = await fetch(trial ? "/api/agency/billing/trial" : "/api/agency/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: plan.id }),
      });
      data = await res.json().catch(() => ({}));
    } catch {
      failed("Couldn’t reach the server. Check your connection and try again.");
      return;
    }
    if (!res.ok) {
      failed(
        typeof data.error === "string" ? data.error : "Something went wrong. Nothing was set up — try again in a minute.",
      );
      return;
    }
    // Success: the button stays busy until the next page replaces this one.
    if (trial) {
      router.push(typeof data.redirect === "string" && data.redirect.startsWith("/") ? data.redirect : "/billing?started=trial");
      return;
    }
    if (typeof data.url !== "string" || !/^https?:\/\//.test(data.url)) {
      failed("Stripe didn’t answer. Nothing was set up — try again in a minute.");
      return;
    }
    window.location.href = data.url;
  }

  const buyText =
    `Your plan starts today. Nothing is charged today: your first bill is on ${formatDay(firstBillDate)}, ` +
    "for the client accounts you have then." +
    (setupFee ? ` The ${formatUsd(setupFee.amount)} agency setup fee is currently waived.` : "");

  return (
    <div className="flex flex-col">
      <div role="group" aria-label="Plans" className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {plans.map((p) => (
          <PlanTile key={p.id} plan={p} selected={p.id === plan.id} onSelect={() => setPlanId(p.id)} />
        ))}
      </div>

      {/* The estimate. The design's "about 8" had no source: this starts at the agency's own count. */}
      <div
        className="mt-5 flex flex-col gap-4 rounded-[var(--radius)] p-4 sm:flex-row sm:items-center sm:justify-between sm:px-5"
        style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}
      >
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 text-[14px]" style={{ color: "var(--text-secondary)" }}>
          <span>With about</span>
          <span className="inline-flex items-center gap-1.5">
            <button
              type="button"
              aria-label="Fewer"
              className="btn-ghost grid h-10 w-10 place-items-center rounded-[var(--radius-sm)] text-[17px] leading-none disabled:opacity-50"
              onClick={() => setCount(accounts - 1)}
              disabled={accounts <= MIN_ACCOUNTS}
            >
              −
            </button>
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              aria-label="Number of client accounts"
              className="field tnum font-semibold"
              style={{ width: 68, height: 40, paddingLeft: 8, paddingRight: 8, textAlign: "center" }}
              value={draft}
              onChange={(e) => onType(e.target.value)}
              onBlur={() => setDraft(String(accounts))}
            />
            <button
              type="button"
              aria-label="More"
              className="btn-ghost grid h-10 w-10 place-items-center rounded-[var(--radius-sm)] text-[17px] leading-none disabled:opacity-50"
              onClick={() => setCount(accounts + 1)}
              disabled={accounts >= MAX_ACCOUNTS}
            >
              +
            </button>
          </span>
          <span>
            {accounts === 1 ? "client account" : "client accounts"} on{" "}
            <strong style={{ color: "var(--text-primary)" }}>{name}</strong>
          </span>
        </div>
        <p className="flex flex-wrap items-baseline gap-x-2 sm:justify-end" aria-live="polite">
          <span
            className="tnum text-[22px] leading-none font-semibold tracking-[-0.01em]"
            style={{ color: "var(--text-primary)" }}
          >
            {formatUsd(est.monthly)}
          </span>
          <span className="text-[13px]" style={{ color: "var(--text-muted)" }}>
            {est.answers === null ? "a month" : `a month · ${est.answers.toLocaleString("en-US")} answers`}
            {est.answers !== null && !PLAN_AI_LIVE && <ComingSoon />}
          </span>
        </p>
      </div>
      <p className="mt-2 text-[12px]" style={{ color: "var(--text-muted)" }}>
        An estimate. You’re billed for the client accounts you actually have on the 1st of each month.
      </p>

      <fieldset className="mt-7">
        <legend className="eyebrow mb-3">How do you want to start?</legend>
        <div className={`grid grid-cols-1 gap-3 ${trialAvailable ? "md:grid-cols-2" : ""}`}>
          {trialAvailable && (
            <StartOption
              value="trial"
              checked={mode === "trial"}
              onSelect={() => setMode("trial")}
              title={`Free for ${TRIAL.days} days`}
              body={
                `No card needed. Up to ${TRIAL.maxClientAccounts} client accounts` +
                (PLAN_AI_LIVE && plan.id === "scale"
                  ? ` and ${TRIAL.askAnswersPerAccount} answers each. `
                  : ". ") +
                "Add a card before the trial ends so your dashboards don’t pause."
              }
            />
          )}
          <StartOption
            value="buy"
            checked={mode === "buy"}
            onSelect={() => setMode("buy")}
            title="Buy now"
            body={buyText}
          />
        </div>
      </fieldset>

      <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-[13px]" style={{ color: "var(--text-secondary)" }}>
          <strong style={{ color: "var(--text-primary)" }}>{`${name} plan`}</strong>
          {` · ${formatUsd(plan.unitAmount)} per client account a month`}
        </p>
        <button
          type="button"
          onClick={start}
          disabled={busy}
          aria-busy={busy}
          className="btn-lime"
          style={{ padding: "11px 20px", fontSize: 14 }}
        >
          {busy
            ? mode === "trial"
              ? "Starting your trial…"
              : "Opening secure checkout…"
            : mode === "trial"
              ? "Start free trial"
              : "Continue to payment"}
          {!busy && <Icon name="chevronRight" size={15} />}
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-3 text-[13px] sm:text-right" style={{ color: "var(--status-critical)" }}>
          {error}
        </p>
      )}

      <p className="mt-8 text-[12px]" style={{ color: "var(--text-muted)" }}>
        Card details are entered on Stripe’s secure page. {PRODUCT_NAME} keeps only the card brand, last 4 digits and expiry.
      </p>
    </div>
  );
}

function PlanTile({ plan, selected, onSelect }: { plan: PlanOffer; selected: boolean; onSelect: () => void }) {
  const copy = PLAN_COPY[plan.id];
  const bullets: PlanBullet[] = [
    aiBullet(plan),
    ...(copy?.bullets ?? []),
  ];
  /*
   * Selected: the accent edge (doubled with a ring, so it reads at a glance)
   * on the violet wash. The "Popular" pill is that same wash, so on a selected
   * tile it sits on the card colour instead or it would vanish into it.
   */
  const style: CSSProperties | undefined = selected
    ? { borderColor: "var(--accent)", background: "var(--violet-100)", boxShadow: "0 0 0 1px var(--accent)" }
    : undefined;
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className="card card-interactive flex h-full flex-col gap-4 p-5 text-left"
      style={style}
    >
      <span className="flex w-full items-start justify-between gap-3">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-[16px] font-semibold tracking-[-0.01em]" style={{ color: "var(--text-primary)" }}>
            {planName(plan)}
          </span>
          {copy?.badge && (
            <span className="badge badge-accent" style={selected ? { background: "var(--card-bg)" } : undefined}>
              {copy.badge}
            </span>
          )}
        </span>
        <span
          aria-hidden="true"
          className="grid h-5 w-5 shrink-0 place-items-center rounded-full"
          style={
            selected
              ? { background: "var(--accent)", color: "var(--accent-ink)" }
              : { border: "1.5px solid var(--border-strong)" }
          }
        >
          {selected && <Icon name="check" size={12} />}
        </span>
      </span>
      <span className="flex items-baseline gap-1.5">
        <span
          className="tnum text-[30px] leading-none font-semibold tracking-[-0.02em]"
          style={{ color: "var(--text-primary)" }}
        >
          {formatUsd(plan.unitAmount)}
        </span>
        {/* Muted ink falls under 4.5:1 on the selected tile's wash in dark (4.27:1). */}
        <span className="text-[13px]" style={{ color: selected ? "var(--text-secondary)" : "var(--text-muted)" }}>
          / client account
        </span>
      </span>
      <span className="flex flex-col gap-2 text-[13px] leading-snug" style={{ color: "var(--text-secondary)" }}>
        {bullets.map((b) => (
          <span key={b.text} className="flex items-start gap-2">
            {/* A tick says "you get this". Not yet, for a feature still to come. */}
            <Icon
              name={b.soon ? "plus" : "check"}
              size={14}
              className="mt-[2px] shrink-0"
              style={{ color: b.soon ? "var(--text-muted)" : "var(--accent)" }}
            />
            <span>
              {b.text}
              {b.soon && <ComingSoon />}
            </span>
          </span>
        ))}
      </span>
    </button>
  );
}

function StartOption({
  value,
  checked,
  onSelect,
  title,
  body,
}: {
  value: StartMode;
  checked: boolean;
  onSelect: () => void;
  title: string;
  body: string;
}) {
  return (
    <label
      className="flex cursor-pointer items-start gap-3 rounded-[var(--radius)] p-3.5 sm:p-4"
      style={{
        background: "var(--card-bg)",
        border: `1px solid ${checked ? "var(--accent)" : "var(--border)"}`,
        boxShadow: checked ? "0 0 0 1px var(--accent)" : undefined,
      }}
    >
      <input
        type="radio"
        name="start-mode"
        value={value}
        checked={checked}
        onChange={onSelect}
        className="mt-[3px] h-4 w-4 shrink-0"
        style={{ accentColor: "var(--accent)" }}
      />
      <span className="min-w-0">
        <span className="block text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
          {title}
        </span>
        <span className="mt-1 block text-[13px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
          {body}
        </span>
      </span>
    </label>
  );
}
