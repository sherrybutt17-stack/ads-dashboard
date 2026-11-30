"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  CATEGORY_LABEL,
  PRIORITY_LABEL,
  TICKET_CATEGORIES,
  TICKET_PRIORITIES,
  type TicketCategory,
  type TicketPriority,
} from "@/lib/support-shared";

/** Raise a ticket. On success, opens the new ticket's thread. */
export function NewTicketForm({ clients }: { clients: { id: string; name: string }[] }) {
  const router = useRouter();
  const [subject, setSubject] = useState("");
  const [category, setCategory] = useState<TicketCategory>("integrations");
  const [priority, setPriority] = useState<TicketPriority>("normal");
  const [clientId, setClientId] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /*
   * 🔴 A second click must not raise the ticket twice. The button stays
   * "Sending…" from the first click until the new ticket's page opens: a
   * successful send never re-enables it — only an error does. The ref covers
   * the moment before React has re-rendered the button as disabled.
   */
  const sending = useRef(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    const failed = (why: string) => {
      sending.current = false;
      setBusy(false);
      setError(why);
    };
    let res: Response;
    let data: { id?: string; error?: unknown };
    try {
      res = await fetch("/api/support", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subject, category, priority, clientId: clientId || null, message }),
      });
      data = await res.json().catch(() => ({}));
    } catch {
      failed("Could not reach the server. Try again.");
      return;
    }
    if (!res.ok) {
      failed(
        typeof data.error === "string" && data.error !== "Invalid input"
          ? data.error
          : "Check the subject (at least 3 characters) and the message.",
      );
      return;
    }
    // Sent: stays busy until the ticket's page replaces this one.
    router.push(`/support/${data.id}`);
    router.refresh();
  }

  const field = "w-full rounded-[var(--radius-sm)] px-3 py-2 text-[13.5px] outline-none";
  const fieldStyle = {
    border: "1px solid var(--border-strong)",
    background: "var(--surface-raised)",
    color: "var(--text-primary)",
  };

  return (
    <form
      onSubmit={submit}
      className="space-y-4 rounded-[var(--radius-lg)] p-5"
      style={{ background: "var(--card-bg)", border: "1px solid var(--border)", boxShadow: "var(--shadow-card)" }}
    >
      <Field label="Subject">
        <input
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          required
          minLength={3}
          maxLength={160}
          placeholder="e.g. Meta spend stopped updating for one client"
          className={field}
          style={fieldStyle}
        />
      </Field>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Field label="Topic">
          <select value={category} onChange={(e) => setCategory(e.target.value as TicketCategory)} className={field} style={fieldStyle}>
            {TICKET_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABEL[c]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Priority">
          <select value={priority} onChange={(e) => setPriority(e.target.value as TicketPriority)} className={field} style={fieldStyle}>
            {TICKET_PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABEL[p]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Client (optional)">
          <select value={clientId} onChange={(e) => setClientId(e.target.value)} className={field} style={fieldStyle}>
            <option value="">Not about one client</option>
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <Field label="What's happening?">
        <textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          required
          maxLength={10_000}
          rows={7}
          placeholder="What you expected, what you see instead, and since when."
          className={`${field} resize-y leading-relaxed`}
          style={fieldStyle}
        />
      </Field>

      {error && (
        <p role="alert" className="text-[13px]" style={{ color: "var(--status-critical)" }}>
          {error}
        </p>
      )}

      <div className="flex items-center justify-end gap-2">
        <Link href="/support" className="rounded-[var(--radius-sm)] px-4 py-2 text-[13.5px]" style={{ color: "var(--text-secondary)" }}>
          Cancel
        </Link>
        <button type="submit" disabled={busy} className="btn-lime">
          {busy ? "Sending…" : "Send ticket"}
        </button>
      </div>
    </form>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[12px] font-semibold" style={{ color: "var(--text-secondary)" }}>
        {label}
      </span>
      {children}
    </label>
  );
}
