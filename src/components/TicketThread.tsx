"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { StatusPill, Pill } from "@/components/SupportInbox";
import {
  PRIORITY_LABEL,
  STATUS_LABEL,
  TICKET_STATUSES,
  categoryLabel,
  formatUtc,
  relativeTime,
  type TicketMessageView,
  type TicketStatus,
  type TicketSummary,
} from "@/lib/support-shared";

/**
 * One ticket: header, the conversation, a reply box, and status controls.
 * The platform team picks any status; an agency can resolve or reopen.
 */
export function TicketThread({
  ticket,
  messages,
  now,
  platform,
  canAct = true,
}: {
  ticket: TicketSummary;
  messages: TicketMessageView[];
  /** When the server rendered the page; "5m ago" is measured from it (`relativeTime`). */
  now: string;
  platform: boolean;
  /** False for read-only platform roles: the thread shows, the controls don't. */
  canAct?: boolean;
}) {
  const router = useRouter();
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState<"reply" | "status" | null>(null);
  const [error, setError] = useState<string | null>(null);
  /*
   * The status just picked, shown at once rather than after the save and the
   * refresh that follows it — the dropdown used to snap back to the old value
   * in between. Tied to the render it was picked in (`now`): the next page
   * data from the server carries a new `now`, and from then on that data wins.
   * A failed save drops it, which puts the old value back.
   */
  const [picked, setPicked] = useState<{ at: string; to: TicketStatus } | null>(null);
  const status = picked && picked.at === now ? picked.to : ticket.status;

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!reply.trim()) return;
    setBusy("reply");
    setError(null);
    try {
      const res = await fetch(`/api/support/${ticket.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: reply }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === "string" ? data.error : "Could not send the reply.");
        return;
      }
      setReply("");
      router.refresh();
    } catch {
      setError("Could not reach the server. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function changeStatus(next: TicketStatus) {
    setPicked({ at: now, to: next });
    setBusy("status");
    setError(null);
    try {
      const res = await fetch(`/api/support/${ticket.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPicked(null);
        setError(typeof data.error === "string" ? data.error : "Could not change the status.");
        return;
      }
      router.refresh();
    } catch {
      setPicked(null);
      setError("Could not reach the server. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const card = { background: "var(--card-bg)", border: "1px solid var(--border)", boxShadow: "var(--shadow-card)" };

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
      <div className="min-w-0 space-y-4">
        <ol className="space-y-3">
          {messages.map((m) => (
            <li
              key={m.id}
              className="rounded-[var(--radius-lg)] p-4"
              style={{
                ...card,
                borderLeft: m.fromSupport ? "3px solid var(--accent)" : "3px solid var(--border-strong)",
              }}
            >
              <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-[13.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {m.fromSupport ? `${m.authorName ?? "Support"} · Platform team` : (m.authorName ?? m.authorEmail ?? "Agency")}
                  {!m.fromSupport && platform && m.authorName && m.authorEmail && (
                    <span className="ml-2 text-[12px] font-normal" style={{ color: "var(--text-muted)" }}>
                      {m.authorEmail}
                    </span>
                  )}
                </span>
                <time
                  dateTime={m.createdAt}
                  title={formatUtc(m.createdAt)}
                  className="text-[12px] tabular-nums"
                  style={{ color: "var(--text-muted)" }}
                >
                  {relativeTime(m.createdAt, now)}
                </time>
              </div>
              <p className="text-[14px] leading-relaxed whitespace-pre-wrap break-words" style={{ color: "var(--text-secondary)" }}>
                {m.body}
              </p>
            </li>
          ))}
        </ol>

        {!canAct ? (
          <p className="rounded-[var(--radius-lg)] p-4 text-[13px]" style={{ ...card, color: "var(--text-muted)" }}>
            Your role can read tickets but not reply to them.
          </p>
        ) : (
        <form onSubmit={send} className="rounded-[var(--radius-lg)] p-4" style={card}>
          <label htmlFor="reply" className="mb-2 block text-[12px] font-semibold" style={{ color: "var(--text-secondary)" }}>
            {platform ? `Reply to ${ticket.agencyName}` : "Reply to the platform team"}
          </label>
          <textarea
            id="reply"
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            rows={4}
            maxLength={10_000}
            placeholder={
              status === "resolved" && !platform
                ? "Replying reopens this ticket."
                : "Write a reply…"
            }
            className="w-full resize-y rounded-[var(--radius-sm)] px-3 py-2 text-[13.5px] leading-relaxed outline-none"
            style={{ border: "1px solid var(--border-strong)", background: "var(--surface-raised)", color: "var(--text-primary)" }}
          />
          {error && (
            <p role="alert" className="mt-2 text-[13px]" style={{ color: "var(--status-critical)" }}>
              {error}
            </p>
          )}
          <div className="mt-3 flex justify-end">
            <button type="submit" disabled={busy !== null || !reply.trim()} className="btn-lime">
              {busy === "reply" ? "Sending…" : "Send reply"}
            </button>
          </div>
        </form>
        )}
      </div>

      <aside className="h-fit space-y-4 rounded-[var(--radius-lg)] p-4 text-[13px]" style={card}>
        <div>
          <div className="mb-1.5 text-[11px] font-semibold tracking-wider uppercase" style={{ color: "var(--text-muted)" }}>
            Status
          </div>
          {platform && !canAct ? (
            <StatusPill status={ticket.status} />
          ) : platform ? (
            <select
              value={status}
              disabled={busy !== null}
              onChange={(e) => changeStatus(e.target.value as TicketStatus)}
              aria-label="Ticket status"
              className="w-full rounded-[var(--radius-sm)] px-3 py-2 text-[13.5px] outline-none"
              style={{ border: "1px solid var(--border-strong)", background: "var(--surface-raised)", color: "var(--text-primary)" }}
            >
              {TICKET_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
            </select>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill status={status} />
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => changeStatus(status === "resolved" ? "open" : "resolved")}
                className="rounded-[var(--radius-sm)] px-3 py-1.5 text-[12.5px] font-medium disabled:opacity-60"
                style={{ border: "1px solid var(--border-strong)", color: "var(--text-primary)" }}
              >
                {status === "resolved" ? "Reopen" : "Mark resolved"}
              </button>
            </div>
          )}
        </div>
        <Meta label="Priority">
          {ticket.priority === "normal" ? (
            "Normal"
          ) : (
            <Pill
              label={PRIORITY_LABEL[ticket.priority]}
              tint={ticket.priority === "urgent" ? "var(--status-critical)" : "var(--status-warning)"}
            />
          )}
        </Meta>
        {platform && <Meta label="Agency">{ticket.agencyName}</Meta>}
        <Meta label="Raised by">
          {ticket.createdByName ?? ticket.createdByEmail ?? "Unknown"}
          {ticket.createdByName && ticket.createdByEmail && (
            <span className="block text-[12px]" style={{ color: "var(--text-muted)" }}>
              {ticket.createdByEmail}
            </span>
          )}
        </Meta>
        <Meta label="Topic">{categoryLabel(ticket.category)}</Meta>
        {ticket.clientName && <Meta label="Client">{ticket.clientName}</Meta>}
        <Meta label="Opened">{formatUtc(ticket.createdAt)}</Meta>
      </aside>
    </div>
  );
}

function Meta({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-[11px] font-semibold tracking-wider uppercase" style={{ color: "var(--text-muted)" }}>
        {label}
      </div>
      <div style={{ color: "var(--text-primary)" }}>{children}</div>
    </div>
  );
}
