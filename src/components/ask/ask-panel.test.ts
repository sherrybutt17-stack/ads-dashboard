import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AskPanel, threadAfter } from "./AskPanel";
import { FAILURE_REASON, STARTER_QUESTIONS, type AskAllowanceView, type AskAnswerView } from "@/lib/ai/ask/shared";

/**
 * The Ask panel as the server renders it — the HTML the browser must then
 * hydrate to the same text.
 */

const RENDERED_AT = "2026-12-04T16:00:00.000Z";

const answer = (over: Partial<AskAnswerView> = {}): AskAnswerView => ({
  id: "a1",
  threadId: "t1",
  createdAt: "2026-12-04T15:55:00.000Z",
  question: "How did Meta do?",
  answer: "Meta spent $2,847.32 in the last 30 days.",
  status: "answered",
  tier: "full",
  counted: true,
  flagged: [],
  sources: [{ platform: "meta", platformLabel: "Meta", period: "last_30_days", label: "4 Nov – 3 Dec 2026" }],
  askedBy: "You",
  ...over,
});

const allowance = (over: Partial<AskAllowanceView> = {}): AskAllowanceView => ({
  pool: 500,
  agencyUsed: 3,
  clientUsed: 1,
  clientCap: 300,
  todayUsed: 1,
  dailyCap: 40,
  nextTier: "full",
  resetsAt: "2027-01-01T00:00:00.000Z",
  dayResetsAt: "2026-12-05T00:00:00.000Z",
  ...over,
});

const render = (over: Partial<Parameters<typeof AskPanel>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(AskPanel, {
      slug: "acme",
      clientName: "Acme",
      initialAnswers: [answer()],
      initialAllowance: allowance(),
      configured: true,
      canAsk: true,
      unavailable: null,
      renderedAt: RENDERED_AT,
      ...over,
    }),
  );

const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;|&apos;/g, "'");

describe("the Ask panel", () => {
  it("🔴 times answers from the page's render, in UTC, so hydration matches", () => {
    const t = text(
      render({
        initialAnswers: [
          answer({ id: "new" }),
          answer({ id: "old", createdAt: "2026-11-30T23:30:00.000Z" }),
        ],
      }),
    );
    expect(t).toContain("You · 5 min ago");
    // Older than a day: a date, and the same date wherever the server or browser is.
    expect(t).toContain("You · 30 Nov");
  });

  it("names a flagged figure's nearest match the way it was written", () => {
    const t = text(
      render({
        initialAnswers: [
          answer({
            flagged: [{ token: "$3,120", nearest: { value: 2847.32, label: "Meta: Ad spend" } }],
          }),
        ],
      }),
    );
    expect(t).toContain("1 figure in this answer doesn't match the dashboard: $3,120 (closest we hold: $2,847.32 — Meta: Ad spend)");
  });

  it("shows read-only roles the answers, with no buttons that do nothing", () => {
    const html = render({ canAsk: false });
    expect(text(html)).toContain("Your role can read these answers but not ask new questions.");
    expect(html).not.toContain("<textarea");
    expect(text(html)).not.toContain("Follow up");
  });

  it("says why it stops at the day's limit, beside the box", () => {
    const t = text(render({ initialAllowance: allowance({ nextTier: null, todayUsed: 40 }) }));
    expect(t).toContain("That's today's 40 questions about Acme. Ask again after midnight UTC.");
  });

  it("asks people not to type a lead's name, and says honestly what is removed", () => {
    const t = text(render());
    expect(t).toContain("don't type a lead's name");
    expect(t).toContain("Emails and phone numbers typed into a question are removed; names aren't");
  });

  it("shows an answer's bold, lists and table as such — never the raw stars and pipes", () => {
    const html = render({
      initialAnswers: [
        answer({
          answer:
            "Meta spent **$2,847.32**.\n\n- 46 leads\n- 12 appointments\n\n| Campaign | Spend |\n|---|---|\n| LASIK | $1,200.00 |",
        }),
      ],
    });
    expect(html).toContain('<strong class="font-semibold"');
    expect(html).toContain("<ul");
    expect(html).toContain("<li><span>46 leads</span></li>");
    // Each block reads in its own direction: an Urdu answer right to left.
    expect(html).toContain('<p dir="auto">');
    expect(html).toContain("<table");
    expect(html).toContain("<th");
    const t = text(html);
    expect(t).toContain("Meta spent $2,847.32.");
    expect(t).not.toContain("**");
    expect(t).not.toContain("|");
  });

  it("🔴 shows markup in an answer as text, never as markup", () => {
    const html = render({ initialAnswers: [answer({ answer: "<script>alert(1)</script> **<img src=x>**" })] });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
  });

  it("🔴 offers no starter questions for a client with no ad account, and says where to connect one", () => {
    const html = render({ initialAnswers: [], adAccountConnected: false });
    expect(text(html)).toContain("Acme has no ad account connected yet, so there are no figures to ask about.");
    expect(html).toContain('href="/c/acme/setup"');
    for (const q of STARTER_QUESTIONS) expect(text(html)).not.toContain(q);
    expect(html).toMatch(/<textarea[^>]*disabled/);
  });

  it("offers the starter questions once an ad account is connected", () => {
    const html = render({ initialAnswers: [] });
    expect(text(html)).toContain(STARTER_QUESTIONS[0]);
    expect(text(html)).not.toContain("no ad account");
    expect(html).not.toMatch(/<textarea[^>]*disabled/);
  });

  it("🔴 shows why a question didn't go through — never an empty card", () => {
    const html = render({
      initialAnswers: [answer({ status: "failed", answer: FAILURE_REASON.key, counted: false, sources: [] })],
    });
    expect(text(html)).toContain("turned down the dashboard's AI key");
    expect(text(html)).toContain("This didn't go through. Not counted.");
    // Nothing to follow up on.
    expect(text(html)).not.toContain("Follow up");
  });

  it("doesn't claim there are no questions when the history couldn't be read", () => {
    const t = text(render({ initialAnswers: [], unavailable: "Ask isn't available right now." }));
    expect(t).toContain("Earlier questions couldn't be loaded just now.");
    expect(t).not.toContain("No questions about Acme yet");
  });
});

describe("which conversation the box continues", () => {
  it("🔴 a new question after an answer — an unrelated one never carries the last one's context", () => {
    expect(threadAfter("answered", null, null, "t1")).toBeNull();
    // After a follow-up too: the next one is a follow-up only when asked for.
    expect(threadAfter("answered", "t1", "t1", "t1")).toBeNull();
    expect(threadAfter("cannot_answer", null, null, "t1")).toBeNull();
    expect(threadAfter("refused", "t1", "t1", "t1")).toBeNull();
  });

  it("the reply, when an answer asked for one more detail", () => {
    expect(threadAfter("clarify", null, null, "t2")).toBe("t2");
  });

  it("the same conversation after a failure, so trying again keeps its context", () => {
    expect(threadAfter("failed", "t1", "t1", "t1")).toBe("t1");
    expect(threadAfter("failed", null, null, "t9")).toBeNull();
  });

  it("whatever the person switched to while waiting", () => {
    expect(threadAfter("clarify", null, "t5", "t2")).toBe("t5");
    expect(threadAfter("answered", "t1", null, "t1")).toBeNull();
  });
});
