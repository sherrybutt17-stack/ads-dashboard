"use client";

import { useEffect, useRef, useState } from "react";

/**
 * The Billing page's buttons that leave for Stripe's own pages.
 *
 * 🔴 No card field anywhere in this app. Every card is typed on Stripe's
 * hosted page; "Manage billing", "Add a card", "Update card" and "Change plan"
 * all open the Stripe customer portal, which the server creates for the
 * signed-in agency (`POST /api/agency/billing/portal`). The browser only ever
 * holds the portal's one-time URL.
 *
 * Exports components only: a server module renders these (rsc-boundary).
 */

/** Mirrors `PortalFlow` in `lib/verispend/billing-ops.ts`, which a browser module may not import. */
type PortalFlow = "payment_method_update" | "subscription_update";

const GHOST =
  "btn-ghost inline-flex h-9 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] px-3.5 text-[13px] font-medium whitespace-nowrap disabled:opacity-60";

/**
 * Coming back with the browser's Back button can restore this page from the
 * back/forward cache exactly as it was left: busy, with the button disabled.
 * `pageshow` with `persisted` is that restore, so the button wakes up again.
 */
function useResetOnRestore(reset: () => void) {
  const latest = useRef(reset);
  useEffect(() => {
    latest.current = reset;
  });
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) latest.current();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
}

export function ManageBillingButton({
  label,
  flow,
  variant,
  align = "start",
}: {
  label: string;
  /** Straight to one task in the portal: the card form, or the plan switcher. */
  flow?: PortalFlow;
  variant: "primary" | "ghost";
  /** Which edge the error lines up with: "end" in the page title's action slot. */
  align?: "start" | "end";
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A second click before React re-renders the button as disabled opens nothing twice.
  const opening = useRef(false);

  useResetOnRestore(() => {
    opening.current = false;
    setBusy(false);
  });

  async function open() {
    if (opening.current) return;
    opening.current = true;
    setBusy(true);
    setError(null);
    const failed = (why: string) => {
      opening.current = false;
      setBusy(false);
      setError(why);
    };
    let res: Response;
    let data: { url?: unknown; error?: unknown };
    try {
      res = await fetch("/api/agency/billing/portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(flow ? { flow } : {}),
      });
      data = await res.json().catch(() => ({}));
    } catch {
      failed("Couldn’t reach the server. Check your connection and try again.");
      return;
    }
    if (!res.ok || typeof data.url !== "string") {
      failed(typeof data.error === "string" ? data.error : "Stripe didn’t answer. Try again in a minute.");
      return;
    }
    // Leaving for Stripe: the button stays busy until the browser has gone.
    window.location.href = data.url;
  }

  return (
    <span className={`inline-flex flex-col gap-1.5 ${align === "end" ? "items-end text-right" : "items-start"}`}>
      <button
        type="button"
        onClick={open}
        disabled={busy}
        aria-busy={busy}
        className={variant === "primary" ? "btn-lime whitespace-nowrap" : GHOST}
      >
        {busy ? "Opening Stripe…" : label}
      </button>
      {error && (
        <span role="alert" className="max-w-[40ch] text-[12px]" style={{ color: "var(--status-critical)" }}>
          {error}
        </span>
      )}
    </span>
  );
}

/** Reloads the page as it is, query and all — the return from Checkout re-checks itself. */
export function RefreshButton({ label = "Refresh" }: { label?: string }) {
  const [busy, setBusy] = useState(false);
  useResetOnRestore(() => setBusy(false));
  return (
    <button
      type="button"
      className={GHOST}
      disabled={busy}
      aria-busy={busy}
      onClick={() => {
        setBusy(true);
        window.location.reload();
      }}
    >
      {busy ? "Refreshing…" : label}
    </button>
  );
}
