"use client";

import { useCallback, useState, type CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { Modal } from "@/components/Modal";
import { Icon } from "@/components/Icon";
import type { SectionCadence } from "@/lib/dashboard/registry";
import { moveSection, orderChanged } from "@/lib/dashboard/reorder";

/**
 * Choose which sections a dashboard shows — §5.
 *
 * **Show/hide only. Reordering is deliberately absent**, and that is a decision
 * rather than a gap. Reorder is the expensive half — drag affordances, keyboard
 * equivalents, order integers, tie-breaks — and the less valuable one: the
 * request that actually exists is "get month-on-month off my screen", which a
 * checkbox answers completely. The stored shape is already an ordered array, so
 * reordering stays purely additive later, with no migration.
 *
 * Three details that are load-bearing rather than decorative:
 *
 *   · **Required sections render, disabled, with the reason.** Hiding the fact
 *     that the lead-source note cannot be turned off would leave someone hunting
 *     for a switch that does not exist.
 *   · **A section that shipped after this layout was saved carries a "New"
 *     badge** and arrives visible. A dashboard that silently omits a newly
 *     shipped capability is the `SHOWN = 0` failure this whole project replaces.
 *   · **The cadence is shown.** Four sections describe fixed trailing windows
 *     and ignore the date picker entirely; someone deciding whether to keep
 *     "Month on month" should know that before they decide.
 */

export interface SectionChoice {
  id: string;
  label: string;
  description: string;
  /*
   * The registry's own union, not a copy of it. Restating the members here left
   * this drawer failing to compile the moment a new cadence shipped, which is
   * the good failure — but the fix is to stop restating them, so a new cadence
   * only ever needs a note below.
   */
  cadence: SectionCadence;
  required: boolean;
  visible: boolean;
  isNew: boolean;
}

/**
 * Whose layout the drawer edits. An agency login has two: its own, which is
 * what it sees on this page, and the client's, which is what the client's
 * login sees. "Lock this layout" only means anything on the client's.
 */
type Audience = "staff" | "client";

/** This page as the client sees it, keeping the range and tab in view. */
function previewHref(slug: string): string {
  const q = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
  q.set("view", "client");
  return `/c/${slug}?${q.toString()}`;
}

const CADENCE_NOTE: Record<SectionChoice["cadence"], string | null> = {
  range: null,
  fixed_windows: "Fixed trailing windows — ignores the date range",
  all_time: "Current state across all time — ignores the date range",
  month: "One calendar month at a time — ignores the date range",
  current_month: "The month in progress — ignores the date range",
};

export function CustomiseSections({
  slug,
  initial,
  locked,
  staff,
  initialUpdatedAt,
}: {
  slug: string;
  initial: SectionChoice[];
  /** The agency has frozen this layout. */
  locked: boolean;
  staff: boolean;
  /** For optimistic concurrency — echoed back on save. */
  initialUpdatedAt: string | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  /*
   * 🔴 An agency login used to have one drawer, and it edited the agency's
   * OWN layout: no audience was ever sent, so the route saved to the caller's.
   * "Lock this layout" therefore locked a view no client ever sees, and the
   * client's dashboard stayed exactly as the client left it. The switch below
   * makes the two views explicit; the lock lives on the client's.
   */
  const [audience, setAudience] = useState<Audience>("staff");
  const [choices, setChoices] = useState(initial);
  /** The order as last loaded or saved, to tell an unsaved reorder. */
  const [baseline, setBaseline] = useState(initial);
  const [isLocked, setIsLocked] = useState(locked);
  const [updatedAt, setUpdatedAt] = useState(initialUpdatedAt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const readOnly = isLocked && !staff;
  const editingClient = staff && audience === "client";
  // A client login has one view and the server picks it; only staff name one.
  const layoutUrl = staff
    ? `/api/c/${slug}/layout?audience=${audience}`
    : `/api/c/${slug}/layout`;

  async function switchTo(next: Audience) {
    if (next === audience || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/c/${slug}/layout?audience=${next}`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.layout) {
        setError(json.error ?? "Could not load that layout");
        return;
      }
      setAudience(next);
      setChoices(json.layout.sections);
      setBaseline(json.layout.sections);
      setIsLocked(Boolean(json.layout.locked));
      setUpdatedAt(json.layout.updatedAt ?? null);
    } catch {
      setError("Could not reach the server");
    } finally {
      setBusy(false);
    }
  }

  const toggle = useCallback((id: string) => {
    setChoices((prev) =>
      prev.map((c) => (c.id === id ? { ...c, visible: !c.visible } : c)),
    );
  }, []);

  /**
   * Move one section up or down by a single place.
   *
   * ── 🔴 Buttons, not drag-and-drop ─────────────────────────────────────
   *
   * Drag is the expected affordance and the wrong one here. It needs pointer
   * handlers, drop targets, an auto-scroll for a list taller than the drawer,
   * a touch fallback, and a parallel keyboard interface — because a
   * drag-only control is unusable by anyone navigating with a keyboard, and
   * this list is a settings surface a client may well be operating that way.
   * Two buttons per row are keyboard-operable by construction, work on touch
   * with no extra code, and are announced correctly by a screen reader without
   * any ARIA at all.
   *
   * The stored layout has always been an ordered array and `resolveLayout` has
   * always sorted by it, so this writes through the existing shape — no
   * migration, no server change.
   */
  const move = useCallback((id: string, direction: -1 | 1) => {
    setChoices((prev) => moveSection(prev, id, direction) as SectionChoice[]);
  }, []);

  const moved = orderChanged(baseline, choices);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(layoutUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sections: choices.map((c) => ({ id: c.id, visible: c.visible })),
          // Only on the client's view: a lock on the agency's own is a no-op.
          ...(editingClient ? { locked: isLocked } : {}),
          // Only sent when a row already exists — a conditional write against
          // nothing is reported as a conflict, which would be confusing on a
          // first save.
          ...(updatedAt ? { ifUnmodifiedSince: updatedAt } : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));

      if (res.status === 409) {
        // Someone else wrote first. Show THEIR layout rather than silently
        // overwriting it, and let the user decide again from the real state.
        setChoices(json.layout?.sections ?? choices);
        setBaseline(json.layout?.sections ?? baseline);
        setUpdatedAt(json.layout?.updatedAt ?? null);
        setError(
          `${json.error} Their version is now shown — change it again if you still want to.`,
        );
        return;
      }
      if (!res.ok) {
        setError(json.error ?? "Could not save");
        return;
      }

      setChoices(json.layout.sections);
      setBaseline(json.layout.sections);
      setUpdatedAt(json.layout.updatedAt);
      setOpen(false);
      router.refresh();
    } catch {
      setError("Could not reach the server");
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(layoutUrl, { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.error ?? "Could not reset");
        return;
      }
      setChoices(json.layout.sections);
      setBaseline(json.layout.sections);
      setIsLocked(Boolean(json.layout.locked));
      setUpdatedAt(json.layout.updatedAt);
      setOpen(false);
      router.refresh();
    } catch {
      setError("Could not reach the server");
    } finally {
      setBusy(false);
    }
  }

  // The button describes the page behind it, which is always the caller's own
  // view: counted from what the page rendered, not from the drawer, which may
  // be showing the client's.
  const hidden = initial.filter((c) => !c.visible).length;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border px-3 py-2 text-[13px] font-medium transition-colors hover:bg-[var(--surface-2)]"
        style={{
          borderColor: "var(--border-strong)",
          color: "var(--text-secondary)",
        }}
      >
        <Icon name="layers" size={13} />
        Sections
        {hidden > 0 && (
          // The count is the honesty mechanism: a dashboard with sections
          // switched off should say so on its face, or the next person to look
          // at it reads a missing block as missing DATA.
          <span
            className="tnum rounded-full px-1.5 text-[10px]"
            style={{ background: "var(--surface-2)", color: "var(--text-muted)" }}
          >
            {initial.length - hidden}/{initial.length}
          </span>
        )}
      </button>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        busy={busy}
        title="Sections on this dashboard"
        description="Choose what appears. Hiding a section never changes any number — it only stops it being drawn."
      >
        <div className="flex flex-col gap-3">
          {staff && (
            <div className="flex flex-col gap-1.5">
              <div
                role="radiogroup"
                aria-label="Whose view to edit"
                className="inline-flex w-fit rounded-[var(--radius-sm)] p-0.5"
                style={{ background: "var(--surface-2)" }}
              >
                {(
                  [
                    ["staff", "Your view"],
                    ["client", "Client's view"],
                  ] as const
                ).map(([value, label]) => {
                  const active = audience === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => void switchTo(value)}
                      disabled={busy}
                      className="rounded-[var(--radius-xs)] px-3 py-1.5 text-[12.5px] font-medium transition-colors disabled:opacity-60"
                      style={{
                        background: active ? "var(--surface-1)" : "transparent",
                        color: active ? "var(--text-primary)" : "var(--text-muted)",
                        boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <p className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                {editingClient
                  ? "What your client sees when they sign in. Your own view doesn't change."
                  : "What you see on this page. Your client's view doesn't change."}
              </p>
            </div>
          )}

          {readOnly && (
            <div
              className="flex items-start gap-2 rounded-[var(--radius-sm)] border p-3 text-xs"
              style={{
                borderColor: "var(--border-strong)",
                background: "var(--surface-2)",
                color: "var(--text-secondary)",
              }}
            >
              <Icon name="alert" size={13} className="mt-[1px] shrink-0" />
              <span>
                Your agency has fixed this layout. Ask them to unlock it if you
                would like to change it.
              </span>
            </div>
          )}

          <ul className="flex flex-col">
            {choices.map((c, i) => (
              <li
                key={c.id}
                className="flex items-start gap-2.5 border-b py-2.5 last:border-b-0"
                style={{ borderColor: "var(--border)" }}
              >
                <input
                  id={`sec-${c.id}`}
                  type="checkbox"
                  checked={c.visible}
                  disabled={c.required || readOnly || busy}
                  onChange={() => toggle(c.id)}
                  className="mt-0.5"
                />
                {/*
                  Order controls. Labelled with the section name rather than
                  "Move up", because a screen reader announces these out of
                  context and twenty-five identical "Move up" buttons are no
                  more use than none.
                */}
                <span className="mt-px flex shrink-0 flex-col">
                  <button
                    type="button"
                    onClick={() => move(c.id, -1)}
                    disabled={i === 0 || readOnly || busy}
                    aria-label={`Move ${c.label} up`}
                    className="rounded-[4px] px-1 leading-none transition-opacity hover:opacity-70 disabled:opacity-25"
                    style={{ color: "var(--text-muted)" }}
                  >
                    <Icon name="arrowUp" size={11} />
                  </button>
                  <button
                    type="button"
                    onClick={() => move(c.id, 1)}
                    disabled={i === choices.length - 1 || readOnly || busy}
                    aria-label={`Move ${c.label} down`}
                    className="rounded-[4px] px-1 leading-none transition-opacity hover:opacity-70 disabled:opacity-25"
                    style={{ color: "var(--text-muted)" }}
                  >
                    <Icon name="arrowDown" size={11} />
                  </button>
                </span>
                <label htmlFor={`sec-${c.id}`} className="min-w-0 flex-1 cursor-pointer">
                  <span
                    className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {c.label}
                    {c.isNew && (
                      <span
                        className="tint-badge rounded-full px-1.5 py-px text-[10px] font-semibold"
                        style={{ "--tint": "var(--accent)" } as CSSProperties}
                      >
                        New
                      </span>
                    )}
                    {c.required && (
                      <span
                        className="rounded-full px-1.5 py-px text-[10px]"
                        style={{
                          background: "var(--surface-2)",
                          color: "var(--text-muted)",
                        }}
                      >
                        Always shown
                      </span>
                    )}
                  </span>
                  <span className="block text-[11px]" style={{ color: "var(--text-muted)" }}>
                    {c.description}
                    {c.required && " It says which leads these numbers count, so it cannot be hidden."}
                  </span>
                  {CADENCE_NOTE[c.cadence] && (
                    <span
                      className="mt-0.5 flex items-center gap-1 text-[10px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <Icon name="help" size={9} />
                      {CADENCE_NOTE[c.cadence]}
                    </span>
                  )}
                </label>
              </li>
            ))}
          </ul>

          {editingClient && (
            <label
              className="flex items-start gap-2 border-t pt-3 text-xs"
              style={{ borderColor: "var(--border)", color: "var(--text-secondary)" }}
            >
              <input
                type="checkbox"
                checked={isLocked}
                onChange={(e) => setIsLocked(e.target.checked)}
                disabled={busy}
                className="mt-0.5"
              />
              <span>
                Lock this layout
                <span className="block" style={{ color: "var(--text-muted)" }}>
                  Your client can still see which sections exist, but can&rsquo;t change
                  them. Agency-only — a client can&rsquo;t clear this for themselves.
                </span>
              </span>
            </label>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => void save()}
              disabled={busy || readOnly}
              className="rounded-[var(--radius-sm)] px-3 py-2 text-[13px] font-medium text-[var(--accent-ink)] disabled:opacity-60"
              style={{ background: "var(--brand, var(--accent))" }}
            >
              {busy ? "Saving…" : "Save"}
            </button>
            {moved && !busy && (
              /*
               * Reordering happens one click at a time and nothing on the page
               * behind the drawer moves until this is saved. Without a line
               * saying so, the obvious reading of "I clicked up four times and
               * the dashboard looks identical" is that the control is broken.
               */
              <span className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                Order changed — save to apply it.
              </span>
            )}
            {!readOnly && (
              <button
                type="button"
                onClick={() => void reset()}
                disabled={busy}
                className="text-[12px] underline underline-offset-2"
                style={{ color: "var(--text-muted)" }}
              >
                Reset to defaults
              </button>
            )}
            {editingClient && (
              /*
               * The saved client layout, not the unsaved one in this drawer:
               * a preview of choices nobody has saved would show a dashboard
               * the client will never see.
               */
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  router.push(previewHref(slug));
                }}
                disabled={busy}
                className="text-[12px] underline underline-offset-2"
                style={{ color: "var(--text-muted)" }}
              >
                Preview as client
              </button>
            )}
            {error && (
              <span
                role="alert"
                className="flex items-start gap-1.5 text-xs"
                style={{ color: "var(--status-critical)" }}
              >
                <Icon name="alert" size={12} className="mt-[2px] shrink-0" />
                {error}
              </span>
            )}
          </div>
        </div>
      </Modal>
    </>
  );
}
