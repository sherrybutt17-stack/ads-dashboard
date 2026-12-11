"use client";

import { useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent } from "react";
import {
  MAX_QUESTION_CHARS,
  STARTER_QUESTIONS,
  STATUS_NOTE,
  type AskAllowanceView,
  type AskAnswerView,
  type AskFlag,
  type AskStatus,
} from "@/lib/ai/ask/shared";
import { parseAnswer, plainAnswer, type Span } from "./answer-markdown";

/**
 * "Ask about [client]": the question box, the answers, and the month's meter.
 *
 * Answers are text, never HTML — the model's words are not trusted markup.
 * The little markdown they may carry (lists, **bold**, one small table) is
 * read by `parseAnswer` into text nodes. Every figure in them was checked on the server; any that matched
 * nothing the dashboard computed arrives flagged, and the flag is shown above
 * the answer, not hidden in it.
 */

const card: CSSProperties = {
  background: "var(--card-bg)",
  border: "1px solid var(--border)",
  boxShadow: "var(--shadow-card)",
};

function shortDate(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(
    new Date(iso),
  );
}

/**
 * "5 min ago", or a UTC date. Pure in `now`, which the page passes in from its
 * own render — so the server's HTML and the browser's first render agree, as
 * hydration requires.
 */
function relativeTime(iso: string, now: number): string {
  const mins = Math.round((now - Date.parse(iso)) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return shortDate(iso);
}

/** The closest figure we hold, written the way the flagged one was: "$2,847.32", "48.9%". */
function shownNearest(f: AskFlag): string {
  const n = f.nearest!.value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  const pre = f.token.match(/^[$£€]/)?.[0] ?? "";
  const post = /%$/.test(f.token) ? "%" : /[×x]$/.test(f.token) ? "×" : "";
  return `${pre}${n}${post}`;
}

/**
 * The conversation the box continues once an answer arrives.
 *
 * A question joins one only when asked to: Follow up on an answer, or the
 * reply to an answer that needs one more detail — what is typed next answers
 * it. After any other answer the box is for a new question, so an unrelated
 * one never carries the last one's context. A failure keeps its place, so
 * trying again asks in the same conversation. And whatever the person switched
 * to while waiting stands.
 */
export function threadAfter(
  status: AskStatus,
  sent: string | null,
  current: string | null,
  answerThread: string,
): string | null {
  if (current !== sent) return current;
  if (status === "clarify") return answerThread;
  if (status === "failed") return current;
  return null;
}

function Meter({ used, of, label }: { used: number; of: number; label: string }) {
  const pct = of > 0 ? Math.min(100, Math.round((used / of) * 100)) : 0;
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between gap-2 text-[12.5px]">
        <span style={{ color: "var(--text-secondary)" }}>{label}</span>
        <span className="tabular-nums" style={{ color: "var(--text-primary)" }}>
          {used} of {of}
        </span>
      </div>
      <div
        className="h-1.5 overflow-hidden rounded-full"
        style={{ background: "var(--surface-2)" }}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={of}
        aria-valuenow={used}
      >
        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: "var(--violet-500)" }} />
      </div>
    </div>
  );
}

function Spans({ spans }: { spans: Span[] }) {
  return (
    <>
      {spans.map((s, n) => {
        const node = s.em ? <em>{s.text}</em> : s.text;
        return s.bold ? (
          <strong key={n} className="font-semibold" style={{ color: "var(--text-primary)" }}>
            {node}
          </strong>
        ) : (
          <span key={n}>{node}</span>
        );
      })}
    </>
  );
}

/**
 * An answer's paragraphs, lists and table, from the little markdown the
 * instructions allow (`parseAnswer`). Text nodes only — never HTML.
 */
function AnswerText({ text }: { text: string }) {
  const blocks = parseAnswer(text);
  return (
    <div className="space-y-2 text-[14px] leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
      {blocks.map((b, n) => {
        switch (b.kind) {
          case "p":
            return (
              <p key={n} dir="auto">
                {b.lines.map((line, l) => (
                  <span key={l}>
                    {l > 0 && <br />}
                    <Spans spans={line} />
                  </span>
                ))}
              </p>
            );
          case "ul":
            return (
              <ul key={n} dir="auto" className="list-disc space-y-1 ps-5">
                {b.items.map((item, k) => (
                  <li key={k}>
                    <Spans spans={item} />
                  </li>
                ))}
              </ul>
            );
          case "ol":
            return (
              <ol key={n} dir="auto" start={b.start} className="list-decimal space-y-1 ps-5">
                {b.items.map((item, k) => (
                  <li key={k}>
                    <Spans spans={item} />
                  </li>
                ))}
              </ol>
            );
          case "table":
            return (
              <div key={n} className="overflow-x-auto">
                <table className="w-full border-collapse text-[13px] tabular-nums">
                  {b.head && (
                    <thead>
                      <tr>
                        {b.head.map((cell, k) => (
                          <th
                            key={k}
                            scope="col"
                            dir="auto"
                            className="border-b px-2 py-1.5 text-start font-semibold"
                            style={{ borderColor: "var(--border)", color: "var(--text-primary)" }}
                          >
                            <Spans spans={cell} />
                          </th>
                        ))}
                      </tr>
                    </thead>
                  )}
                  <tbody>
                    {b.rows.map((row, r) => (
                      <tr key={r}>
                        {row.map((cell, k) => (
                          <td key={k} dir="auto" className="border-b px-2 py-1.5 align-top" style={{ borderColor: "var(--border)" }}>
                            <Spans spans={cell} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
        }
      })}
    </div>
  );
}

function AnswerCard({
  a,
  now,
  followUp,
  isFollowUp,
}: {
  a: AskAnswerView;
  now: number;
  /** Absent for a role that cannot ask: no button that does nothing. */
  followUp: ((threadId: string) => void) | null;
  isFollowUp: boolean;
}) {
  const note = STATUS_NOTE[a.status];
  return (
    <li className="rounded-[var(--radius-lg)] p-4" style={card}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <p dir="auto" className="min-w-0 text-[14px] font-semibold break-words" style={{ color: "var(--text-primary)" }}>
          {isFollowUp && (
            <span className="mr-2 text-[11px] font-medium uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
              Follow-up
            </span>
          )}
          {a.question}
        </p>
        <span className="text-[12px] tabular-nums" style={{ color: "var(--text-muted)" }}>
          {a.askedBy ? `${a.askedBy} · ` : ""}
          <time dateTime={a.createdAt}>{relativeTime(a.createdAt, now)}</time>
        </span>
      </div>

      {a.flagged.length > 0 && (
        <div
          className="mb-3 rounded-[var(--radius)] border px-3 py-2 text-[12.5px]"
          style={{
            borderColor: "var(--status-critical)",
            background: "color-mix(in srgb, var(--status-critical) 8%, transparent)",
            color: "var(--text-secondary)",
          }}
          role="alert"
        >
          <strong style={{ color: "var(--text-primary)" }}>
            {a.flagged.length} figure{a.flagged.length === 1 ? "" : "s"} in this answer {a.flagged.length === 1 ? "doesn't" : "don't"} match
            the dashboard:
          </strong>{" "}
          {a.flagged.map((f, n) => (
            <span key={`${f.token}-${n}`}>
              {n > 0 && "; "}
              <code>{f.token}</code>
              {f.nearest && ` (closest we hold: ${shownNearest(f)} — ${f.nearest.label})`}
            </span>
          ))}
          . Check before using {a.flagged.length === 1 ? "it" : "them"}.
        </div>
      )}

      {a.answer && <AnswerText text={a.answer} />}

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px]" style={{ color: "var(--text-muted)" }}>
        {a.tier === "quick" && a.status === "answered" && (
          <span className="badge" title="Full answers for this month are used up, so this is a shorter answer from a smaller model.">
            Quick answer
          </span>
        )}
        {note && <span>{note}</span>}
        {a.sources.length > 0 && (
          <span>
            From:{" "}
            {a.sources.map((s) => `${s.platformLabel}, ${s.label}`).join(" · ")}
          </span>
        )}
        {followUp && (a.status === "answered" || a.status === "clarify") && (
          <button
            type="button"
            onClick={() => followUp(a.threadId)}
            className="ml-auto underline underline-offset-2 hover:opacity-80"
            style={{ color: "var(--text-secondary)" }}
          >
            {a.status === "clarify" ? "Reply" : "Follow up"}
          </button>
        )}
      </div>
    </li>
  );
}

export function AskPanel({
  slug,
  clientName,
  initialAnswers,
  initialAllowance,
  configured,
  canAsk,
  adAccountConnected = true,
  unavailable,
  renderedAt,
}: {
  slug: string;
  clientName: string;
  initialAnswers: AskAnswerView[];
  initialAllowance: AskAllowanceView | null;
  configured: boolean;
  /** False for read-only platform roles, whose writes are refused. */
  canAsk: boolean;
  /** False when the client has no ad account: there are no figures to ask about yet. */
  adAccountConnected?: boolean;
  /** Set when the history could not be read — the page still renders. */
  unavailable: string | null;
  /** When the server rendered the page (ISO): "now" for the first render, so hydration matches. */
  renderedAt: string;
}) {
  const [answers, setAnswers] = useState(initialAnswers);
  const [allowance, setAllowance] = useState(initialAllowance);
  const [question, setQuestion] = useState("");
  const [threadId, setThreadId] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(unavailable);
  const [now, setNow] = useState(() => Date.parse(renderedAt));
  // Read out to screen readers when an answer arrives.
  const [announcement, setAnnouncement] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);

  async function ask(text: string) {
    const q = text.trim();
    if (!q || pending || disabled) return;
    const sentThread = threadId;
    setPending(q);
    setError(null);
    try {
      const res = await fetch(`/api/c/${slug}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: q, threadId }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        answer?: AskAnswerView;
        allowance?: AskAllowanceView;
        error?: string;
        warning?: string;
      };
      if (body.allowance) setAllowance(body.allowance);
      if (!res.ok || !body.answer) {
        setError(body.error ?? "Ask couldn't answer just now. Try again.");
        return;
      }
      const a = body.answer;
      setAnswers((prev) => [a, ...prev]);
      setThreadId((cur) => threadAfter(a.status, sentThread, cur, a.threadId));
      // Keep the question after a failure, so trying again is one keypress;
      // never wipe a draft typed while waiting.
      if (a.status !== "failed") setQuestion((cur) => (cur.trim() === q ? "" : cur));
      setAnnouncement(
        a.status === "failed"
          ? `This didn't go through. ${plainAnswer(a.answer)}`.trim()
          : a.answer
            ? `Answer: ${plainAnswer(a.answer)}`
            : (STATUS_NOTE[a.status] ?? "Answered."),
      );
      if (body.warning) setError(body.warning);
    } catch {
      setError("Could not reach the server. Try again.");
    } finally {
      setPending(null);
      setNow(Date.now());
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    void ask(question);
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    // 229: Safari's keydown for the Enter that confirms an IME conversion.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void ask(question);
    }
  }

  function followUp(id: string) {
    setThreadId(id);
    box.current?.focus();
  }

  const disabled = !configured || !canAsk || !adAccountConnected || pending !== null || allowance?.nextTier === null;
  // The conversation the box continues, newest turn first in `answers`.
  const following = threadId ? answers.find((b) => b.threadId === threadId) : undefined;

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
      <div className="min-w-0 space-y-4">
        {!canAsk ? (
          <div className="rounded-[var(--radius-lg)] p-4 text-[13px]" style={{ ...card, color: "var(--text-muted)" }}>
            <p>Your role can read these answers but not ask new questions.</p>
            {error && (
              <p role="alert" className="mt-2" style={{ color: "var(--status-critical)" }}>
                {error}
              </p>
            )}
          </div>
        ) : (
          <form onSubmit={submit} className="rounded-[var(--radius-lg)] p-4" style={card}>
            <label
              htmlFor="ask-question"
              dir="auto"
              className="mb-2 block truncate text-[12px] font-semibold"
              style={{ color: "var(--text-secondary)" }}
            >
              {following
                ? `${following.status === "clarify" ? "Reply to" : "Follow up on"} “${following.question}”`
                : threadId
                  ? "Follow up"
                  : `Ask about ${clientName}`}
            </label>
            <textarea
              id="ask-question"
              ref={box}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={onKey}
              rows={3}
              maxLength={MAX_QUESTION_CHARS}
              disabled={!configured || !adAccountConnected}
              placeholder="For example: why did cost per lead go up this month?"
              aria-describedby="ask-hint"
              className="w-full resize-y rounded-[var(--radius-sm)] px-3 py-2 text-[13.5px] leading-relaxed outline-none"
              style={{ border: "1px solid var(--border-strong)", background: "var(--surface-raised)", color: "var(--text-primary)" }}
            />
            {error && (
              <p role="alert" className="mt-2 text-[13px]" style={{ color: "var(--status-critical)" }}>
                {error}
              </p>
            )}
            {!configured && (
              <p className="mt-2 text-[13px]" style={{ color: "var(--text-muted)" }}>
                Ask isn&apos;t switched on yet: the AI key is not set.
              </p>
            )}
            {configured && !adAccountConnected && (
              <p className="mt-2 text-[13px]" style={{ color: "var(--text-secondary)" }}>
                {clientName} has no ad account connected yet, so there are no figures to ask about.{" "}
                <a href={`/c/${slug}/setup`} className="underline underline-offset-2 hover:opacity-80">
                  Connect one on the Connections page
                </a>
                .
              </p>
            )}
            {allowance?.nextTier === null && (
              <p className="mt-2 text-[13px]" style={{ color: "var(--text-secondary)" }}>
                That&apos;s today&apos;s {allowance.dailyCap} questions about {clientName}. Ask again after midnight UTC.
              </p>
            )}
            <p id="ask-hint" className="mt-2 text-[12px]" style={{ color: "var(--text-muted)" }}>
              Ask about figures, not people: don&apos;t type a lead&apos;s name.
            </p>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px]" style={{ color: "var(--text-muted)" }}>
                {threadId ? (
                  <button
                    type="button"
                    onClick={() => setThreadId(null)}
                    className="underline underline-offset-2 hover:opacity-80"
                  >
                    Start a new question instead
                  </button>
                ) : (
                  "Enter to ask · Shift+Enter for a new line"
                )}
              </span>
              <button type="submit" disabled={disabled || !question.trim()} className="btn-lime">
                {pending ? "Looking at the figures…" : "Ask"}
              </button>
            </div>
          </form>
        )}

        <p className="sr-only" aria-live="polite">
          {announcement}
        </p>
        <div aria-live="polite">
          {pending && (
            <div className="mb-3 rounded-[var(--radius-lg)] p-4" style={card}>
              <p className="mb-2 text-[14px] font-semibold break-words" style={{ color: "var(--text-primary)" }}>
                {pending}
              </p>
              <div className="skeleton h-3 w-3/4 rounded-full" />
              <div className="skeleton mt-2 h-3 w-1/2 rounded-full" />
            </div>
          )}
        </div>

        {answers.length === 0 && !pending && unavailable ? (
          <p className="rounded-[var(--radius-lg)] p-4 text-[13px]" style={{ ...card, color: "var(--text-muted)" }}>
            Earlier questions couldn&apos;t be loaded just now.
          </p>
        ) : answers.length === 0 && !pending && !adAccountConnected ? (
          // No suggestions that can only fail: the box above says what to do first.
          <p className="rounded-[var(--radius-lg)] p-4 text-[13px]" style={{ ...card, color: "var(--text-muted)" }}>
            No questions about {clientName} yet.
          </p>
        ) : answers.length === 0 && !pending ? (
          <div className="rounded-[var(--radius-lg)] p-4" style={card}>
            <p className="mb-3 text-[13px]" style={{ color: "var(--text-muted)" }}>
              No questions about {clientName} yet. Try one of these:
            </p>
            <div className="flex flex-wrap gap-2">
              {STARTER_QUESTIONS.map((q) => (
                <button
                  key={q}
                  type="button"
                  disabled={disabled}
                  onClick={() => void ask(q)}
                  className="rounded-full border px-3 py-1.5 text-[12.5px] transition-colors hover:opacity-80 disabled:opacity-50"
                  style={{ borderColor: "var(--border-strong)", color: "var(--text-secondary)", background: "var(--surface-2)" }}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <ol className="space-y-3">
            {answers.map((a) => {
              // A follow-up is any answer that is not the first in its thread.
              const older = answers.filter((b) => b.threadId === a.threadId && b.createdAt < a.createdAt);
              return (
                <AnswerCard
                  key={a.id}
                  a={a}
                  now={now}
                  followUp={canAsk ? followUp : null}
                  isFollowUp={older.length > 0}
                />
              );
            })}
          </ol>
        )}
      </div>

      <aside className="h-fit space-y-4 rounded-[var(--radius-lg)] p-4 text-[13px]" style={card}>
        <div>
          <div className="mb-2 text-[11px] font-semibold tracking-wider uppercase" style={{ color: "var(--text-muted)" }}>
            This month
          </div>
          {allowance ? (
            <div className="space-y-3">
              <Meter used={allowance.agencyUsed} of={allowance.pool} label="Full answers, whole agency" />
              <Meter used={allowance.clientUsed} of={allowance.clientCap} label={`For ${clientName}`} />
              <Meter used={allowance.todayUsed} of={allowance.dailyCap} label="Questions today" />
              {allowance.nextTier === "quick" && (
                <p style={{ color: "var(--text-secondary)" }}>
                  Full answers are used up until {shortDate(allowance.resetsAt)}. You&apos;ll get quick answers until
                  then — shorter, from a smaller model. Nothing is charged.
                </p>
              )}
              {allowance.nextTier === null && (
                <p style={{ color: "var(--text-secondary)" }}>
                  That&apos;s today&apos;s questions about {clientName}. Ask again after midnight UTC.
                </p>
              )}
              <p style={{ color: "var(--text-muted)" }}>
                Answers that fail, can&apos;t be answered or ask you for more detail aren&apos;t counted. The month
                starts again on {shortDate(allowance.resetsAt)}.
              </p>
            </div>
          ) : (
            <p style={{ color: "var(--text-muted)" }}>The month&apos;s count isn&apos;t available right now.</p>
          )}
        </div>
        <div>
          <div className="mb-1.5 text-[11px] font-semibold tracking-wider uppercase" style={{ color: "var(--text-muted)" }}>
            How it works
          </div>
          <ul className="list-disc space-y-1.5 pl-4" style={{ color: "var(--text-secondary)" }}>
            <li>It reads this client&apos;s figures from the dashboard: spend, leads, the funnel, campaigns, ads, audience splits, budget pacing and how up to date the data is. Sums and percentages are worked out by the app, not guessed.</li>
            <li>Every number in an answer is checked against those figures. One that doesn&apos;t match is flagged.</li>
            <li>
              The dashboard never sends the AI a lead&apos;s name, email or phone number. Emails and phone numbers
              typed into a question are removed; names aren&apos;t, so don&apos;t type one.
            </li>
            <li>Answers are for your team. Nothing here is shown to the client.</li>
          </ul>
        </div>
      </aside>
    </div>
  );
}
