"use client";

import { useMemo, useState, type CSSProperties } from "react";
import { Icon } from "@/components/Icon";
import {
  PRIORITY_LABEL,
  STATUS_LABEL,
  TICKET_LIST_LIMIT,
  categoryLabel,
  relativeTime,
  type TicketCounts,
  type TicketStatus,
  type TicketSummary,
} from "@/lib/support-shared";

type Filter = "active" | TicketStatus | "all";

/**
 * The ticket list. One component for both audiences: the platform team sees
 * every agency's tickets with who raised them; an agency sees its own.
 *
 * `counts` come from the server, over every ticket in scope; `tickets` is only
 * the newest page of them. `now` is when the server rendered, so "5m ago"
 * reads the same in both renders (see `relativeTime`).
 */
export function SupportInbox({
  tickets,
  counts,
  now,
  platform,
}: {
  tickets: TicketSummary[];
  counts: TicketCounts;
  now: string;
  platform: boolean;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("active");
  const truncated = tickets.length >= TICKET_LIST_LIMIT && counts.all > tickets.length;

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tickets.filter((t) => {
      if (filter === "active" && t.status === "resolved") return false;
      if (filter !== "active" && filter !== "all" && t.status !== filter) return false;
      if (!q) return true;
      return [t.subject, t.agencyName, t.clientName, t.createdByName, t.createdByEmail, `#${t.number}`]
        .some((v) => (v ?? "").toLowerCase().includes(q));
    });
  }, [tickets, query, filter]);

  const filters: { key: Filter; label: string }[] = [
    { key: "active", label: `Active (${counts.active})` },
    { key: "open", label: `Open (${counts.open})` },
    { key: "in_progress", label: `In progress (${counts.in_progress})` },
    { key: "resolved", label: `Resolved (${counts.resolved})` },
    { key: "all", label: `All (${counts.all})` },
  ];

  return (
    <section
      className="rounded-[var(--radius-lg)]"
      style={{ background: "var(--card-bg)", border: "1px solid var(--border)", boxShadow: "var(--shadow-card)" }}
    >
      <div className="flex flex-wrap items-end justify-between gap-3 px-5 pt-5 pb-4">
        <div role="group" aria-label="Filter tickets by status" className="flex flex-wrap gap-1.5">
          {filters.map((f) => (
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
        <label
          className="flex h-9 items-center gap-2 rounded-[var(--radius-sm)] px-3"
          style={{ border: "1px solid var(--border-strong)", background: "var(--surface-raised)" }}
        >
          <Icon name="search" size={15} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={platform ? "Search tickets, agencies, people" : "Search tickets"}
            aria-label="Search tickets"
            className="w-[220px] bg-transparent text-[13px] outline-none"
            style={{ color: "var(--text-primary)" }}
          />
        </label>
      </div>

      {tickets.length === 0 ? (
        <p className="px-5 pb-10 pt-4 text-center text-[13.5px]" style={{ color: "var(--text-muted)" }}>
          {platform
            ? "No agency has raised a ticket yet."
            : "No tickets yet. Raise one when something needs the platform team."}
        </p>
      ) : (
        <ul>
          {shown.map((t) => {
            const waitingOnSupport = t.status !== "resolved" && !t.lastMessageFromSupport;
            return (
              <li key={t.id} style={{ borderTop: "1px solid var(--border)" }}>
                <a
                  href={`/support/${t.id}`}
                  className="grid grid-cols-1 gap-x-4 gap-y-1 px-5 py-3.5 transition-colors hover:bg-[var(--surface-app)] sm:grid-cols-[minmax(0,1fr)_auto]"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[12px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                        #{t.number}
                      </span>
                      <span className="truncate text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
                        {t.subject}
                      </span>
                      {t.priority !== "normal" && (
                        <Pill
                          label={PRIORITY_LABEL[t.priority]}
                          tint={t.priority === "urgent" ? "var(--status-critical)" : "var(--status-warning)"}
                        />
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                      {platform && <span className="font-medium">{t.agencyName}</span>}
                      <span>{t.createdByName ?? t.createdByEmail ?? "Unknown"}{platform && t.createdByName && t.createdByEmail ? ` · ${t.createdByEmail}` : ""}</span>
                      <span style={{ color: "var(--text-muted)" }}>{categoryLabel(t.category)}</span>
                      {t.clientName && <span style={{ color: "var(--text-muted)" }}>Client: {t.clientName}</span>}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                    {waitingOnSupport ? (
                      <span className="text-[12px] font-medium" style={{ color: "var(--status-warning)" }}>
                        {platform ? "Needs a reply" : "Waiting on support"}
                      </span>
                    ) : t.status !== "resolved" ? (
                      <span className="text-[12px] font-medium" style={{ color: "var(--accent)" }}>
                        {platform ? "Waiting on agency" : "Support replied"}
                      </span>
                    ) : null}
                    <StatusPill status={t.status} />
                    <span className="w-[72px] text-right text-[12px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                      {relativeTime(t.lastMessageAt, now)}
                    </span>
                  </div>
                </a>
              </li>
            );
          })}
          {shown.length === 0 && (
            <li className="px-5 py-8 text-center text-[13px]" style={{ color: "var(--text-muted)", borderTop: "1px solid var(--border)" }}>
              No tickets match.
            </li>
          )}
        </ul>
      )}

      {truncated && tickets.length > 0 && (
        <p className="px-5 py-3 text-[12.5px]" style={{ color: "var(--text-muted)", borderTop: "1px solid var(--border)" }}>
          Showing the newest {tickets.length}. Search and filters only look at these.
        </p>
      )}
    </section>
  );
}

export function StatusPill({ status }: { status: TicketStatus }) {
  const tint =
    status === "open" ? "var(--status-warning)" : status === "in_progress" ? "var(--accent)" : "var(--status-good)";
  return <Pill label={STATUS_LABEL[status]} tint={tint} />;
}

export function Pill({ label, tint }: { label: string; tint: string }) {
  return (
    <span
      className="tint-badge inline-flex rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold tracking-wide whitespace-nowrap uppercase"
      style={{ "--tint": tint } as CSSProperties}
    >
      {label}
    </span>
  );
}
