"use client";

import Link from "next/link";
import { Fragment, useMemo, useState, type CSSProperties } from "react";
import {
  KIND_LABEL,
  type ClientIntegrations,
  type ConnectionState,
  type IntegrationKind,
} from "@/lib/integrations-shared";
import { Icon } from "@/components/Icon";

type Filter = "all" | "attention";

const KIND_ORDER: IntegrationKind[] = ["crm", "meta", "google", "tiktok", "alerts"];

const STATE_STYLE: Record<ConnectionState, { label: string; tint: string }> = {
  live: { label: "Live", tint: "var(--status-good)" },
  warning: { label: "Behind", tint: "var(--status-warning)" },
  broken: { label: "Broken", tint: "var(--status-critical)" },
  paused: { label: "Paused", tint: "var(--text-muted)" },
  missing: { label: "Not connected", tint: "var(--text-muted)" },
};

/**
 * Every active client account in the agencies this member may see, with the
 * accounts each one has connected behind a per-row dropdown.
 *
 * Read-only: no reconnect or re-test here. Those act on a tenant's credentials
 * and belong on the client's own Connections page (`/c/<slug>/setup`), which
 * the name links to.
 */
export function IntegrationsTable({
  rows,
  emptyNote,
}: {
  rows: ClientIntegrations[];
  /** Shown instead of the table body when there are no clients at all. */
  emptyNote?: string;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<Set<string>>(new Set());

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (filter === "attention" && !r.needsAttention) return false;
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.agency.toLowerCase().includes(q) ||
        r.items.some((i) => i.name.toLowerCase().includes(q) || (i.ref ?? "").toLowerCase().includes(q))
      );
    });
  }, [rows, query, filter]);

  const attentionCount = rows.filter((r) => r.needsAttention).length;
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <section
      className="rounded-[var(--radius-lg)]"
      style={{ background: "var(--card-bg)", border: "1px solid var(--border)", boxShadow: "var(--shadow-card)" }}
    >
      <div className="flex flex-wrap items-end justify-between gap-3 px-5 pt-5 pb-4">
        <div>
          <h2 className="text-[17px] font-semibold" style={{ color: "var(--section-ink, var(--text-primary))" }}>
            Client accounts
          </h2>
          <p className="mt-0.5 text-[12.5px]" style={{ color: "var(--text-muted)" }}>
            {rows.length} active {rows.length === 1 ? "client" : "clients"} · open a row to see its connected accounts
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label
            className="flex h-9 items-center gap-2 rounded-[var(--radius-sm)] px-3"
            style={{ border: "1px solid var(--border-strong)", background: "var(--surface-raised)" }}
          >
            <Icon name="search" size={15} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search clients, agencies, accounts"
              aria-label="Search clients, agencies or accounts"
              className="w-[220px] bg-transparent text-[13px] outline-none"
              style={{ color: "var(--text-primary)" }}
            />
          </label>
          {/* The house filter chip (globals.css `.chip`): pressed is ink, not lime. */}
          <div role="group" aria-label="Filter clients" className="flex flex-wrap gap-1.5">
            {(
              [
                { key: "all", label: "All" },
                { key: "attention", label: `Needs attention (${attentionCount})` },
              ] as const
            ).map((f) => (
              <button
                key={f.key}
                type="button"
                aria-pressed={filter === f.key}
                onClick={() => setFilter(f.key)}
                className="chip font-medium whitespace-nowrap"
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-[13px]">
          <thead>
            <tr style={{ color: "var(--text-muted)", borderBottom: "1px solid var(--border)" }}>
              <Th>Client</Th>
              <Th>Agency</Th>
              <Th>Connected accounts</Th>
              <Th>Status</Th>
              <Th right>
                <span className="sr-only">Show accounts</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const isOpen = open.has(r.id);
              const total = Object.values(r.connected).reduce((s, n) => s + (n ?? 0), 0);
              return (
                <Fragment key={r.id}>
                  <tr
                    onClick={() => toggle(r.id)}
                    className="cursor-pointer"
                    style={{
                      borderBottom: isOpen ? undefined : "1px solid var(--border)",
                      background: isOpen ? "var(--surface-app)" : undefined,
                    }}
                  >
                    <td className="px-4 py-3 font-semibold" style={{ color: "var(--text-primary)" }}>
                      <Link
                        href={`/c/${r.slug}/setup`}
                        onClick={(e) => e.stopPropagation()}
                        className="hover:underline"
                      >
                        {r.name}
                      </Link>
                    </td>
                    <td className="px-4 py-3" style={{ color: "var(--text-secondary)" }}>
                      {r.agency}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="mr-1 font-semibold tabular-nums" style={{ color: "var(--text-primary)" }}>
                          {total}
                        </span>
                        {KIND_ORDER.filter((k) => r.connected[k]).map((k) => (
                          <span
                            key={k}
                            className="rounded-full px-2 py-0.5 text-[11.5px] whitespace-nowrap"
                            style={{ border: "1px solid var(--border)", color: "var(--text-secondary)" }}
                          >
                            {KIND_LABEL[k]}
                            {r.connected[k]! > 1 ? ` ×${r.connected[k]}` : ""}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <Pill
                        label={r.needsAttention ? "Needs attention" : "OK"}
                        tint={r.needsAttention ? "var(--status-critical)" : "var(--status-good)"}
                      />
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        aria-label={`${isOpen ? "Hide" : "Show"} accounts for ${r.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggle(r.id);
                        }}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-xs)]"
                        style={{ border: "1px solid var(--border)", color: "var(--text-secondary)" }}
                      >
                        <Chevron open={isOpen} />
                      </button>
                    </td>
                  </tr>
                  {isOpen && (
                    <tr style={{ borderBottom: "1px solid var(--border)", background: "var(--surface-app)" }}>
                      <td colSpan={5} className="px-4 pt-0 pb-4">
                        <ul
                          className="overflow-hidden rounded-[var(--radius)]"
                          style={{ border: "1px solid var(--border)", background: "var(--card-bg)" }}
                        >
                          {r.items.map((i, idx) => (
                            <li
                              key={`${i.kind}-${i.ref ?? i.name}-${idx}`}
                              className="grid grid-cols-[120px_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5 px-4 py-2.5"
                              style={{ borderTop: idx === 0 ? undefined : "1px solid var(--border)" }}
                            >
                              <span className="text-[12px] font-medium" style={{ color: "var(--text-muted)" }}>
                                {KIND_LABEL[i.kind]}
                              </span>
                              <span className="min-w-0">
                                <span className="block truncate" style={{ color: "var(--text-primary)" }}>
                                  {i.name}
                                  {i.ref && (
                                    <span className="ml-2 text-[11.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                                      {i.ref}
                                    </span>
                                  )}
                                </span>
                                <span className="block text-[12px]" style={{ color: "var(--text-secondary)" }}>
                                  {i.note}
                                </span>
                              </span>
                              <Pill label={STATE_STYLE[i.state].label} tint={STATE_STYLE[i.state].tint} />
                            </li>
                          ))}
                        </ul>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {shown.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center" style={{ color: "var(--text-muted)" }}>
                  {rows.length === 0 && emptyNote ? emptyNote : "No clients match."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Th({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return (
    <th
      className={`px-4 py-2.5 text-[11px] font-semibold tracking-wider whitespace-nowrap uppercase ${right ? "text-right" : "text-left"}`}
    >
      {children}
    </th>
  );
}

function Pill({ label, tint }: { label: string; tint: string }) {
  return (
    <span
      className="tint-badge inline-flex rounded-full px-2.5 py-1 text-[11px] font-semibold tracking-wide whitespace-nowrap uppercase"
      style={{ "--tint": tint } as CSSProperties}
    >
      {label}
    </span>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      style={{ transform: open ? "rotate(180deg)" : undefined, transition: "transform 150ms" }}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}
