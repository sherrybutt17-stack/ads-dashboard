"use client";

import { useMemo, useState, type CSSProperties } from "react";
import type { AgencyRow } from "@/lib/platform-admin";
import { Icon } from "@/components/Icon";

/**
 * Every agency, searchable.
 *
 * Read-only by design: there is no "Open as support" button, because signing
 * into another agency mints a session and writes an audit row — an action, not
 * a view.
 */
export function AgenciesTable({
  rows,
  now,
  emptyNote,
}: {
  rows: AgencyRow[];
  /** The server render's clock, as ISO — every date below is worded against it. */
  now: string;
  /** Shown instead of the table body when there are no agencies at all. */
  emptyNote?: string;
}) {
  const [query, setQuery] = useState("");

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => r.name.toLowerCase().includes(q) || (r.owner ?? "").toLowerCase().includes(q));
  }, [rows, query]);

  return (
    <section
      className="rounded-[var(--radius-lg)]"
      style={{ background: "var(--card-bg)", border: "1px solid var(--border)", boxShadow: "var(--shadow-card)" }}
    >
      <div className="flex flex-wrap items-end justify-between gap-3 px-5 pt-5 pb-4">
        <div>
          <h2 className="text-[17px] font-semibold" style={{ color: "var(--section-ink, var(--text-primary))" }}>
            All agencies
          </h2>
          <p className="mt-0.5 text-[12.5px]" style={{ color: "var(--text-muted)" }}>
            {rows.length} {rows.length === 1 ? "agency" : "agencies"} · sorted by client accounts
          </p>
        </div>
        <label
          className="flex h-9 items-center gap-2 rounded-[var(--radius-sm)] px-3"
          style={{ border: "1px solid var(--border-strong)", background: "var(--surface-raised)" }}
        >
          <Icon name="search" size={15} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search agencies or owners"
            aria-label="Search agencies or owners"
            className="w-[200px] bg-transparent text-[13px] outline-none"
            style={{ color: "var(--text-primary)" }}
          />
        </label>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-[13px]">
          <thead>
            <tr style={{ color: "var(--text-muted)", borderBottom: "1px solid var(--border)" }}>
              <Th>Agency</Th>
              <Th right>Active clients</Th>
              <Th right>Healthy clients</Th>
              <Th>Owner</Th>
              <Th>Joined</Th>
              <Th>Last active</Th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id} style={{ borderBottom: "1px solid var(--border)" }}>
                <td className="px-4 py-3 font-semibold" style={{ color: "var(--text-primary)" }}>
                  {r.name}
                  {r.suspended && (
                    <span
                      className="tint-badge ml-2 inline-flex rounded-full px-2 py-0.5 align-middle text-[10.5px] font-semibold tracking-wide whitespace-nowrap uppercase"
                      style={{ "--tint": "var(--status-critical)" } as CSSProperties}
                    >
                      Suspended
                    </span>
                  )}
                  {r.totalClients > r.activeClients && (
                    <span className="ml-2 text-[11.5px] font-normal" style={{ color: "var(--text-muted)" }}>
                      +{r.totalClients - r.activeClients} paused/archived
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 text-right tabular-nums" style={{ color: "var(--text-primary)" }}>
                  {r.activeClients}
                </td>
                <td className="px-4 py-3 text-right tabular-nums" style={{ color: "var(--text-secondary)" }}>
                  {r.healthyClients}
                  {r.brokenClients > 0 && (
                    <span style={{ color: "var(--status-warning)" }}> · {r.brokenClients} broken</span>
                  )}
                  {r.silentCrm > 0 && (
                    <span style={{ color: "var(--status-warning)" }}> · {r.silentCrm} silent</span>
                  )}
                </td>
                <td className="px-4 py-3" style={{ color: "var(--text-secondary)" }}>
                  {r.owner ?? "–"}
                </td>
                <td className="px-4 py-3 tabular-nums" style={{ color: "var(--text-secondary)" }}>
                  {formatDay(r.joinedAt, now)}
                </td>
                <td className="px-4 py-3" style={{ color: "var(--text-secondary)" }}>
                  {r.lastActiveAt ? relativeDay(r.lastActiveAt, now) : "Never"}
                </td>
              </tr>
            ))}
            {shown.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center" style={{ color: "var(--text-muted)" }}>
                  {rows.length === 0 && emptyNote ? emptyNote : "No agencies match."}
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

/**
 * "Nov 3", or "Nov 3, 2025" outside the current year.
 *
 * 🔴 In UTC, against the server's clock. This component renders twice — on the
 * server, then again in the browser to hydrate — and the two must print the
 * same text. A date formatted in each machine's own timezone, or measured
 * against each machine's own `Date.now()`, can differ between them (a login at
 * 23:30 UTC is already the next day in Tokyo), and React then throws the
 * server's HTML away. So the timezone is fixed and "now" comes down from the
 * page.
 */
export function formatDay(iso: string, now: string): string {
  const d = new Date(iso);
  const sameYear = d.getUTCFullYear() === new Date(now).getUTCFullYear();
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: "UTC",
  });
}

/** "Today", "Yesterday", "12 days ago", then the date — all measured from `now`. */
export function relativeDay(iso: string, now: string): string {
  const days = Math.floor((Date.parse(now) - Date.parse(iso)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 30) return `${days} days ago`;
  return formatDay(iso, now);
}
