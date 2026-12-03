"use client";

import { useEffect, useState } from "react";
import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";
import { Icon } from "@/components/Icon";
import { SenderLine } from "@/components/SenderLine";
import type { SenderSummary } from "@/lib/email-domains/identity";
import { periodLabel, startPointer, upcomingSend } from "@/lib/reports/schedule";

/**
 * Emailing this client their report on a schedule.
 *
 * ── What the panel has to say out loud ────────────────────────────────
 *
 * Three things, because each one is a way this quietly fails:
 *
 *   · **When the next email goes, and what it covers** — a date and a time,
 *     worked out by the same functions the cron runs. A monthly schedule sends
 *     the previous complete month on the 1st; someone enabling it on the 15th
 *     is entitled to know that nothing goes out until then. This line used to
 *     name only a period — "Next email covers 23 Nov – 29 Nov 2026 — already
 *     sent" — and never said when, which is how a schedule switched on during
 *     a Tuesday came to email last week's report that afternoon unannounced.
 *   · **Whether the sender domain will actually deliver.** Mail from an
 *     unauthenticated domain is filed as spam, and a report sitting in a junk
 *     folder is worse than one never sent — the agency believes it arrived and
 *     the client believes it never did.
 *   · **The last failure, if there was one.** A schedule that silently stopped
 *     working is the `SHOWN = 0` failure of this feature.
 */

interface Schedule {
  enabled: boolean;
  cadence: "weekly" | "monthly";
  sendHour: number;
  recipients: string[];
  linkTtlDays: number;
  lastSentPeriod: string | null;
  lastSentAt: string | null;
  lastError: string | null;
}

interface Loaded {
  schedule: Schedule | null;
  configured: boolean;
  senderProblem: string | null;
  /** The last email this schedule actually sent, from `report_sends`. */
  lastSend?: { sentAt: string; periodStart: string; periodEnd: string } | null;
  /** Whose address the report would leave from. */
  sender?: SenderSummary | null;
}

/**
 * "Mon 7 Dec at 09:00", on the client's clock.
 *
 * Never throws: a timezone the browser cannot read makes the date invalid, and
 * `format` throws on an invalid date — which in a render takes the whole Setup
 * page down with it. The server-side copy of this text would merely 500.
 */
function when(at: Date | string, timezone: string, withYear = false): string {
  try {
    return format(
      new TZDate(new Date(at), timezone),
      withYear ? "EEE d MMM yyyy 'at' HH:mm" : "EEE d MMM 'at' HH:mm",
    );
  } catch {
    return new Date(at).toUTCString();
  }
}

/** A recipient list compared as the server stores it: trimmed, lowercased, deduplicated. */
function sameRecipients(a: string[], b: string[]) {
  const norm = (list: string[]) =>
    [...new Set(list.map((r) => r.trim().toLowerCase()).filter(Boolean))].sort().join(",");
  return norm(a) === norm(b);
}

const EMPTY: Schedule = {
  enabled: false,
  cadence: "monthly",
  sendHour: 8,
  recipients: [],
  linkTtlDays: 30,
  lastSentPeriod: null,
  lastSentAt: null,
  lastError: null,
};

export function ReportSchedule({
  clientId,
  platform = "meta",
  timezone,
}: {
  clientId: string;
  platform?: "meta" | "google";
  timezone: string;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [draft, setDraft] = useState<Schedule>(EMPTY);
  const [recipientText, setRecipientText] = useState("");
  const [busy, setBusy] = useState<null | "save" | "send">(null);
  // "info": nothing was sent and nothing is wrong — a report already gone out.
  const [note, setNote] = useState<{ kind: "ok" | "bad" | "info"; text: string } | null>(null);
  // The clock the "next email" line reads. State rather than a call during
  // render, so a render stays pure; refreshed with every load and save.
  const [now, setNow] = useState(() => Date.now());

  /*
   * 🔴 Kept current while the page is open. A panel loaded at 08:40 and edited
   * at 09:10 otherwise previews the clock of 08:40, and promises "Mon 7 Dec at
   * 09:00" for a week that saving at 09:10 passes over. Read in an interval
   * and an event listener — never during render.
   */
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(tick, 30_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);

  /*
   * 🔴 A failed load must not look like "no schedule here".
   *
   * This used to be `.then(r => r.json()).catch(() => {})`, which produced two
   * silent failures and no visible one. A network error left `loaded` null and
   * the `if (!loaded) return null` below made the entire panel VANISH — so the
   * operator concludes the feature does not exist rather than that a request
   * failed, and there is nothing to retry. A non-OK response was worse: an
   * error body parses perfectly well as JSON, so `loaded` became
   * `{ error: "..." }`, every field it reads came back undefined, and the panel
   * rendered a confident empty schedule for a client that has one.
   *
   * This screen decides whether a real person receives an email. An empty state
   * has to name its own cause here, exactly as the dashboard's do.
   */
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let live = true;
    fetch(`/api/clients/${clientId}/reports?platform=${platform}`)
      .then(async (r) => {
        // Checked BEFORE parsing: a 403 or 500 carries a JSON body too.
        if (!r.ok) throw new Error(String(r.status));
        return (await r.json()) as Loaded;
      })
      .then((json: Loaded) => {
        if (!live) return;
        // Cleared here rather than in the effect body: a synchronous setState
        // during an effect cascades a render, and this is the only path that
        // can legitimately clear the error anyway.
        setLoadError(false);
        setLoaded(json);
        setNow(Date.now());
        const s = json.schedule ?? EMPTY;
        setDraft(s);
        setRecipientText((s.recipients ?? []).join(", "));
      })
      .catch(() => {
        if (live) setLoadError(true);
      });
    return () => {
      live = false;
    };
  }, [clientId, platform, reloadKey]);

  const recipients = recipientText
    .split(/[,\s]+/)
    .map((r) => r.trim())
    .filter(Boolean);

  async function submit(sendNow: boolean) {
    setBusy(sendNow ? "send" : "save");
    setNote(null);
    try {
      const res = await fetch(`/api/clients/${clientId}/reports`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform,
          enabled: draft.enabled,
          cadence: draft.cadence,
          sendHour: draft.sendHour,
          recipients,
          linkTtlDays: draft.linkTtlDays,
          ...(sendNow ? { sendNow: true } : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNote({ kind: "bad", text: json.error ?? "Could not save." });
        return;
      }
      if (json.schedule) {
        setDraft(json.schedule);
        // What is saved now, so the form reads as saved rather than edited.
        setLoaded((l) => (l ? { ...l, schedule: json.schedule } : l));
      }
      // Read the panel back: a send changes "Last sent", which only the server
      // knows, and the load also resets the clock the "Next email" line reads.
      setReloadKey((k) => k + 1);
      if (sendNow) {
        setNote(
          json.sent
            ? {
                kind: "ok",
                text: `Sent the ${json.document === "report" ? "report" : "board"} for ${json.period} to ${json.recipients} recipient${json.recipients === 1 ? "" : "s"}.`,
              }
            : { kind: json.alreadySent ? "info" : "bad", text: json.error ?? "Nothing to send." },
        );
      } else {
        setNote({ kind: "ok", text: "Saved." });
      }
    } catch {
      setNote({ kind: "bad", text: "Could not reach the server." });
    } finally {
      setBusy(null);
    }
  }

  if (loadError) {
    return (
      <section className="card p-5" aria-label="Scheduled report">
        <h2 className="text-sm font-semibold" style={{ color: "var(--section-ink, var(--text-primary))" }}>
          Email the board on a schedule
        </h2>
        <p className="mt-2 text-[13px]" style={{ color: "var(--status-critical)" }}>
          Could not load the schedule for this client. Any existing schedule is
          unchanged and still running — this is a problem reading it, not a
          problem with the schedule itself.
        </p>
        <button
          type="button"
          className="btn mt-3"
          onClick={() => setReloadKey((k) => k + 1)}
        >
          Try again
        </button>
      </section>
    );
  }

  if (!loaded) return null;

  const blocked = !loaded.configured || Boolean(loaded.senderProblem);

  /** Any edit makes the last "Saved." stale, so it goes. */
  function edit(patch: Partial<Schedule>) {
    setDraft({ ...draft, ...patch });
    setNote(null);
  }

  const saved = loaded.schedule;
  const dirty =
    draft.enabled !== (saved ?? EMPTY).enabled ||
    draft.cadence !== (saved ?? EMPTY).cadence ||
    draft.sendHour !== (saved ?? EMPTY).sendHour ||
    draft.linkTtlDays !== (saved ?? EMPTY).linkTtlDays ||
    !sameRecipients(recipients, (saved ?? EMPTY).recipients ?? []);

  /*
   * 🔴 The next email, for the form AS EDITED: where saving it would leave the
   * schedule's pointer (`startPointer`), then the first send after it
   * (`upcomingSend`) — the functions the server and the cron run, so this
   * line cannot promise a time the cron does not keep. With the box unticked
   * it answers "and if I switch it on?".
   */
  let next: ReturnType<typeof upcomingSend> | null = null;
  try {
    next = upcomingSend(
      {
        cadence: draft.cadence,
        timezone,
        sendHour: draft.sendHour,
        lastSentKey: startPointer(
          {
            before: saved
              ? {
                  enabled: draft.enabled ? saved.enabled : false,
                  cadence: saved.cadence,
                  lastSentKey: saved.lastSentPeriod,
                  hasRecipients: (saved.recipients ?? []).length > 0,
                }
              : null,
            after: {
              enabled: true,
              cadence: draft.cadence,
              sendHour: draft.sendHour,
              /*
               * As it will be once it CAN send. With no address the line says
               * so instead of a date; computing it as "not able to send" left
               * the pointer behind and previewed a catch-up of last period.
               */
              hasRecipients: true,
            },
            timezone,
          },
          new Date(now),
        ),
      },
      new Date(now),
    );
  } catch {
    // An unreadable timezone: say less rather than take the page down.
    next = null;
  }
  const nextWhen = next ? when(next.at, timezone) : null;

  return (
    <section className="card p-5" aria-label="Scheduled report">
      <h2 className="text-sm font-semibold" style={{ color: "var(--section-ink, var(--text-primary))" }}>
        Email the board on a schedule
      </h2>
      <p className="mt-0.5 text-xs" style={{ color: "var(--text-muted)" }}>
        {/* The board, since Dec 2026: the schedule used to link the standard
            report, whose figures need not match the board the client sees. */}
        Sends a link to this client&rsquo;s board for the week or month, as the
        board stands when the email goes — not an attachment, so it expires, can be
        revoked, and shows corrected figures if Meta restates them.
      </p>

      {blocked && (
        <p
          className="mt-3 rounded-[var(--radius)] border px-3 py-2.5 text-[12.5px] leading-relaxed"
          style={{
            borderColor: "var(--border)",
            background: "var(--surface-1)",
            color: "var(--text-secondary)",
          }}
        >
          {!loaded.configured ? (
            <>
              <strong style={{ color: "var(--text-primary)" }}>
                Email is not configured.
              </strong>{" "}
              Set <code>RESEND_API_KEY</code> and <code>RESEND_FROM</code> (or <code>REPORT_FROM</code>) to
              enable this. Everything else on this page works without it.
            </>
          ) : (
            <>
              <strong style={{ color: "var(--status-critical)" }}>
                This sender will not deliver.
              </strong>{" "}
              {loaded.senderProblem}
            </>
          )}
        </p>
      )}
      {!blocked && (
        <div className="mt-2">
          <SenderLine sender={loaded.sender} />
        </div>
      )}

      <div className="mt-4 grid gap-3">
        <label className="flex items-start gap-2 text-[13px]">
          <input
            type="checkbox"
            checked={draft.enabled}
            disabled={blocked || busy !== null}
            onChange={(e) => edit({ enabled: e.target.checked })}
            className="mt-0.5"
          />
          <span style={{ color: "var(--text-primary)" }}>
            Send automatically
            <span className="block text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {/*
                A date, a time and a period. A monthly schedule covers the
                previous COMPLETE month — someone switching this on mid-month
                should not be waiting for an email that is not due yet.
              */}
              {!next ? (
                draft.enabled ? "On." : "Off."
              ) : draft.enabled && recipients.length === 0 ? (
                // The cron sends nothing without a recipient — so no date.
                "Nothing is sent until you add an email address below."
              ) : draft.enabled && next.overdue ? (
                <>
                  Next email <strong style={{ color: "var(--text-secondary)" }}>due now</strong>, going
                  out on the next hourly run, covering {next.period.label}.
                </>
              ) : draft.enabled ? (
                <>
                  Next email <strong style={{ color: "var(--text-secondary)" }}>{nextWhen}</strong>{" "}
                  ({timezone}), covering {next.period.label}.
                </>
              ) : (
                <>
                  Off. Switched on, the first email would go{" "}
                  <strong style={{ color: "var(--text-secondary)" }}>{nextWhen}</strong> ({timezone}),
                  covering {next.period.label}.
                </>
              )}
            </span>
          </span>
        </label>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
            How often
            <select
              value={draft.cadence}
              disabled={busy !== null}
              onChange={(e) => edit({ cadence: e.target.value as Schedule["cadence"] })}
              className="mt-1 w-full rounded-[var(--radius-sm)] border px-2.5 py-2 text-[13px]"
              style={{
                borderColor: "var(--border-strong)",
                background: "var(--surface-1)",
                color: "var(--text-primary)",
              }}
            >
              {/* Short enough for a phone-width select: the day it sends, and what it covers. */}
              <option value="monthly">Monthly — on the 1st, for last month</option>
              <option value="weekly">Weekly — every Monday, for last week</option>
            </select>
          </label>

          <label className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
            Sent at
            <select
              value={draft.sendHour}
              disabled={busy !== null}
              onChange={(e) => edit({ sendHour: Number(e.target.value) })}
              className="mt-1 w-full rounded-[var(--radius-sm)] border px-2.5 py-2 text-[13px]"
              style={{
                borderColor: "var(--border-strong)",
                background: "var(--surface-1)",
                color: "var(--text-primary)",
              }}
            >
              {Array.from({ length: 24 }, (_, h) => (
                <option key={h} value={h}>
                  {String(h).padStart(2, "0")}:00
                </option>
              ))}
            </select>
            <span className="mt-0.5 block text-[11px]" style={{ color: "var(--text-muted)" }}>
              {/* The client's own clock, not the server's. "Usually": the
                  hourly trigger fires somewhere inside its hour, and in a
                  half-hour timezone the send can wait for the next one. */}
              {timezone} time · usually within the hour
            </span>
          </label>
        </div>

        <label className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
          Send to
          <input
            type="text"
            value={recipientText}
            disabled={busy !== null}
            onChange={(e) => {
              setRecipientText(e.target.value);
              setNote(null);
            }}
            placeholder="owner@example.com, partner@example.com"
            className="mt-1 w-full rounded-[var(--radius-sm)] border px-2.5 py-2 text-[13px]"
            style={{
              borderColor: "var(--border-strong)",
              background: "var(--surface-1)",
              color: "var(--text-primary)",
            }}
          />
          <span className="mt-0.5 block text-[11px]" style={{ color: "var(--text-muted)" }}>
            {recipients.length === 0
              ? "Comma separated. Nothing sends without at least one."
              : `${recipients.length} recipient${recipients.length === 1 ? "" : "s"}`}
          </span>
        </label>

        <label className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
          Link stays open for
          <select
            value={draft.linkTtlDays}
            disabled={busy !== null}
            onChange={(e) => edit({ linkTtlDays: Number(e.target.value) })}
            className="mt-1 w-full rounded-[var(--radius-sm)] border px-2.5 py-2 text-[13px] sm:w-48"
            style={{
              borderColor: "var(--border-strong)",
              background: "var(--surface-1)",
              color: "var(--text-primary)",
            }}
          >
            <option value={7}>7 days</option>
            <option value={30}>30 days</option>
            <option value={90}>90 days</option>
          </select>
        </label>
      </div>

      {draft.lastError && (
        <p
          className="mt-3 flex items-start gap-1.5 text-[12px]"
          style={{ color: "var(--status-critical)" }}
        >
          <Icon name="alert" size={12} className="mt-[2px] shrink-0" />
          {/* A schedule that stopped working silently is this feature's version
              of the empty spreadsheet block. */}
          Last send failed: {draft.lastError}
        </p>
      )}

      {loaded.lastSend && !draft.lastError && (
        <p className="mt-3 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
          {/* What actually went out, from the send log — on the client's clock,
              not as raw UTC dates ("Last sent 2026-11-29 on 2026-12-01"). */}
          Last sent {when(loaded.lastSend.sentAt, timezone, true)} ({timezone}), covering{" "}
          {periodLabel(loaded.lastSend.periodStart, loaded.lastSend.periodEnd)}.
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void submit(false)}
          disabled={busy !== null}
          className="rounded-[var(--radius-sm)] px-3 py-2 text-[13px] font-medium text-[var(--accent-ink)] disabled:opacity-60"
          style={{ background: "var(--brand, var(--accent))" }}
        >
          {busy === "save" ? "Saving…" : "Save"}
        </button>
        <button
          type="button"
          onClick={() => void submit(true)}
          disabled={busy !== null || blocked || recipients.length === 0}
          className="rounded-[var(--radius-sm)] border px-3 py-2 text-[13px] font-medium disabled:opacity-50"
          style={{
            borderColor: "var(--border-strong)",
            color: "var(--text-secondary)",
          }}
        >
          {busy === "send" ? "Sending…" : "Send now"}
        </button>
        {dirty && !note && (
          <span className="text-[12px]" style={{ color: "var(--text-muted)" }}>
            Not saved yet.
          </span>
        )}
        {note && (
          <span
            role="status"
            className="text-[12px]"
            style={{
              color:
                note.kind === "ok"
                  ? "var(--status-good)"
                  : note.kind === "info"
                    ? "var(--text-secondary)"
                    : "var(--status-critical)",
            }}
          >
            {note.text}
          </span>
        )}
      </div>

      <p className="mt-3 text-[11px] leading-relaxed" style={{ color: "var(--text-muted)" }}>
        {/*
          "Send now" is not a separate path — it claims the period the same way
          the schedule does, so pressing it twice sends once.
        */}
        &ldquo;Send now&rdquo; emails the board for the last complete{" "}
        {draft.cadence === "weekly" ? "week" : "month"} straight away. A report is
        never sent twice, so one that has already gone out is not sent again.
      </p>
    </section>
  );
}
