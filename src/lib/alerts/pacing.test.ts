import { describe, it, expect } from "vitest";
import {
  decidePacingAlert,
  composePacingBody,
  composePacingLines,
  lastAlertFor,
  readPacingAlertLog,
  recordPacingAlerts,
  writePacingAlertLog,
  ALERT_THRESHOLD,
  COOLDOWN_DAYS,
  MIN_DAYS_TO_ACT,
  type PacingAlertItem,
  type PacingAlertLog,
  type PacingAlertState,
} from "./pacing";
import type { AdPlatform } from "@/lib/platforms";
import { PACE_TOLERANCE } from "@/lib/metrics/pacing";
import type { MonthPacing } from "@/lib/budgets";

/**
 * What this alert must NOT do is most of what it does, so most of these tests
 * assert silence. A channel that pings daily about the same drift gets muted,
 * and it is the lead alerts — the ones with a five-minute half-life — that are
 * lost when it does.
 */

const NOW = new Date("2026-08-10T16:00:00Z");

/** A £3,100 August, mid-month, drifting by whatever `variance` says. */
function pacing(over: Partial<MonthPacing> = {}): MonthPacing {
  const budget = 3100;
  const projected = over.projectedSpend ?? 3100;
  return {
    status: "on_pace",
    budget,
    spendToDate: 908,
    spendThroughYesterday: 900,
    completeDays: 9,
    daysInMonth: 31,
    daysRemaining: 22,
    expectedToDate: 900,
    paceRatio: 1,
    projectedSpend: projected,
    projectionSource: "forecast",
    projectedVariance: projected - budget,
    remainingBudget: budget - 908,
    dailyTargetRemaining: 100,
    monthKey: "2026-08",
    currency: "USD",
    isCurrentMonth: true,
    pipeState: "live",
    spendTrusted: true,
    ...over,
  };
}

const NEVER: PacingAlertState = { at: null, status: null };

function decide(p: MonthPacing, last: PacingAlertState = NEVER, now = NOW) {
  return decidePacingAlert({
    pacing: p,
    alertsEnabled: true,
    hasDestination: true,
    last,
    now,
  });
}

describe("when it stays quiet", () => {
  it("says nothing about a client on pace", () => {
    expect(decide(pacing()).send).toBe(false);
    expect(decide(pacing()).reason).toBe("on_pace");
  });

  it("says nothing when there is no budget to pace against", () => {
    // A settings task, not an operational alarm.
    const p = pacing({ status: "no_budget", budget: null, projectedVariance: null });
    expect(decide(p).reason).toBe("no_budget");
  });

  it("says nothing before the month can be judged", () => {
    expect(decide(pacing({ status: "too_early" })).reason).toBe("too_early");
  });

  it("🔴 says nothing once it is too late to act", () => {
    /*
     * "Projected to underspend by £1,200" on the 30th is a post-mortem wearing
     * an alarm's clothing — there is no move left to make, and the message
     * spends the channel's credibility on nothing.
     */
    const p = pacing({
      status: "under",
      projectedSpend: 2000,
      projectedVariance: -1100,
      daysRemaining: MIN_DAYS_TO_ACT - 1,
    });
    expect(decide(p).reason).toBe("too_late");
  });

  it("🔴 leaves a buffer between the dashboard's band and the channel's", () => {
    /*
     * Pacing calls anything past ±10% off-pace, which is right for a panel
     * someone is deliberately reading. Pushing at that threshold would ping on
     * ordinary delivery lumpiness, so a drift between the two is visible on the
     * dashboard and silent here.
     */
    expect(ALERT_THRESHOLD).toBeGreaterThan(PACE_TOLERANCE);
    const justOffPace = pacing({
      status: "under",
      projectedSpend: 3100 * (1 - (ALERT_THRESHOLD - 0.02)),
    });
    justOffPace.projectedVariance = justOffPace.projectedSpend! - 3100;
    expect(decide(justOffPace).reason).toBe("within_threshold");
  });

  it("🔴 does not repeat the same verdict daily", () => {
    // The client 20% underspent on the 8th is still 20% underspent on the 9th.
    const p = pacing({ status: "under", projectedSpend: 2000, projectedVariance: -1100 });
    const yesterday = { at: new Date(NOW.getTime() - 86_400_000), status: "under" };
    expect(decide(p, yesterday).reason).toBe("cooldown");
  });

  it("respects the destination being switched off", () => {
    const p = pacing({ status: "under", projectedSpend: 2000, projectedVariance: -1100 });
    expect(
      decidePacingAlert({
        pacing: p,
        alertsEnabled: false,
        hasDestination: true,
        last: NEVER,
        now: NOW,
      }).reason,
    ).toBe("disabled");
    expect(
      decidePacingAlert({
        pacing: p,
        alertsEnabled: true,
        hasDestination: false,
        last: NEVER,
        now: NOW,
      }).reason,
    ).toBe("no_destination");
  });
});

describe("when it speaks", () => {
  const under = pacing({
    status: "under",
    projectedSpend: 2000,
    projectedVariance: -1100,
  });

  it("calls a material underspend", () => {
    const d = decide(under);
    expect(d.send).toBe(true);
    expect(d.kind).toBe("under");
  });

  it("calls a material overspend", () => {
    const over = pacing({ status: "over", projectedSpend: 4200, projectedVariance: 1100 });
    expect(decide(over).kind).toBe("over");
  });

  it("🔴 breaks the cooldown when the drift REVERSES", () => {
    /*
     * The expensive silence. A client that was underspending and is now
     * overspending has a genuinely new problem, and a purely time-based
     * cooldown would swallow it for a week.
     */
    const over = pacing({ status: "over", projectedSpend: 4200, projectedVariance: 1100 });
    const yesterday = { at: new Date(NOW.getTime() - 86_400_000), status: "under" };
    expect(decide(over, yesterday).send).toBe(true);
  });

  it("repeats a standing verdict once the cooldown has passed", () => {
    const old = {
      at: new Date(NOW.getTime() - (COOLDOWN_DAYS + 1) * 86_400_000),
      status: "under",
    };
    expect(decide(under, old).send).toBe(true);
  });

  it("🔴 reports an exhausted budget even when the pace band says on-pace", () => {
    /*
     * A client can sit inside ±10% on the very day the money runs out, and "on
     * pace" is not the thing to say about an account that is about to stop
     * delivering.
     */
    const dry = pacing({ status: "on_pace", remainingBudget: 0, spendToDate: 3100 });
    const d = decide(dry);
    expect(d.send).toBe(true);
    expect(d.kind).toBe("exhausted");
  });

  it("reports an exhausted budget even late in the month", () => {
    // Money already gone is worth saying on any day: the account has stopped
    // spending whether or not there is time left to change it.
    const dry = pacing({
      status: "on_pace",
      remainingBudget: 0,
      spendToDate: 3100,
      daysRemaining: 2,
    });
    expect(decide(dry).kind).toBe("exhausted");
  });

  it("does not call a closed month exhausted", () => {
    // No days remaining: nothing is about to stop, the month simply ended.
    const done = pacing({
      status: "on_pace",
      remainingBudget: 0,
      spendToDate: 3100,
      daysRemaining: 0,
    });
    expect(decide(done).send).toBe(false);
  });
});

describe("what the message says", () => {
  const ctx = {
    clientName: "Growth Guild",
    dashboardUrl: "https://example.com/c/gg",
  };
  const item = (
    kind: PacingAlertItem["kind"],
    p: MonthPacing,
    platform: AdPlatform = "meta",
  ): PacingAlertItem => ({ platform, kind, pacing: p });

  it("leads with the platform and the client, and carries the numbers to act on", () => {
    const p = pacing({
      status: "under",
      projectedSpend: 2000,
      projectedVariance: -1100,
      dailyTargetRemaining: 100,
    });
    const lines = composePacingLines([item("under", p)], ctx);
    expect(lines[0]).toBe("Underspending on Meta — Growth Guild");
    // The agreed figure, the projection and the gap — not just a verdict.
    expect(lines[1]).toContain("August 2026");
    expect(lines[1]).toContain("$3,100");
    expect(lines[1]).toContain("$2,000");
    expect(lines[1]).toContain("$1,100");
    // The one actionable instruction.
    expect(lines[2]).toContain("$100/day");
    expect(lines.at(-1)).toBe(ctx.dashboardUrl);
  });

  it("says what an exhausted budget means rather than only that it happened", () => {
    const p = pacing({ remainingBudget: 0, spendToDate: 3100, daysRemaining: 12 });
    const lines = composePacingLines([item("exhausted", p, "google")], ctx);
    expect(lines[0]).toBe("Google budget spent with 12 days left — Growth Guild");
    expect(lines.join(" ")).toContain("Delivery stops");
  });

  it("omits the link rather than printing a broken one", () => {
    const lines = composePacingLines([item("under", pacing())], { ...ctx, dashboardUrl: null });
    expect(lines.some((l) => l.includes("http"))).toBe(false);
  });

  it("puts two platforms in ONE message, each under its own heading", () => {
    const under = pacing({ status: "under", projectedSpend: 2000, projectedVariance: -1100 });
    const over = pacing({
      status: "over",
      projectedSpend: 4200,
      projectedVariance: 1100,
      currency: "GBP",
    });
    const lines = composePacingLines(
      [item("under", under, "meta"), item("over", over, "google")],
      ctx,
    );
    expect(lines[0]).toBe("Budgets off pace on Meta and Google — Growth Guild");
    expect(lines).toContain("Underspending on Meta");
    expect(lines).toContain("Overspending on Google");
    // Each platform in its own currency.
    const google = lines.slice(lines.indexOf("Overspending on Google")).join(" ");
    expect(google).toContain("£4,200");
  });

  it("builds a Slack body and a Discord body from the same message", () => {
    const p = pacing({ status: "under", projectedSpend: 2000, projectedVariance: -1100 });
    const slack = composePacingBody("slack", [item("under", p, "tiktok")], ctx) as {
      text: string;
      blocks: Array<{ text?: { text: string } }>;
    };
    expect(slack.text).toBe("Underspending on TikTok — Growth Guild");
    expect(slack.blocks[0].text?.text.startsWith("*Underspending on TikTok")).toBe(true);

    const discord = composePacingBody("discord", [item("under", p, "tiktok")], ctx) as {
      content: string;
    };
    expect(discord.content.startsWith("**Underspending on TikTok")).toBe(true);
  });
});

describe("what was last said is kept per platform", () => {
  const T = new Date("2026-08-08T16:00:00Z");

  it("round-trips through its stored form", () => {
    const log: PacingAlertLog = {
      meta: { kind: "under", at: T, month: "2026-08" },
      google: { kind: "exhausted", at: NOW },
    };
    expect(readPacingAlertLog(writePacingAlertLog(log), NOW)).toEqual(log);
  });

  it("🔴 never carries a cooldown into the next month", () => {
    /*
     * Google's budget ran out on the last day of November and was reported.
     * December's smaller budget is spent by the 4th: that is a new month's
     * money, not a repeat, and must go out the first day it can be judged
     * rather than three days later when November's cooldown lapses.
     */
    const lastDayOfNov = new Date("2026-11-30T18:23:00Z");
    const log: PacingAlertLog = {
      google: { kind: "exhausted", at: lastDayOfNov, month: "2026-11" },
    };
    const dec4 = new Date("2026-12-04T15:23:00Z");
    const decemberSpent = pacing({
      monthKey: "2026-12",
      budget: 400,
      spendToDate: 473,
      remainingBudget: 0,
      daysRemaining: 28,
    });
    const d = decide(decemberSpent, lastAlertFor(log, "google", "2026-12"), dec4);
    expect(d).toEqual({ send: true, kind: "exhausted", reason: null });

    // Within the same month it is still a repeat.
    expect(lastAlertFor(log, "google", "2026-11")).toEqual({
      at: lastDayOfNov,
      status: "exhausted",
    });
  });

  it("falls back to the clock for entries written before the month was kept", () => {
    const log = readPacingAlertLog("exhausted", T);
    expect(lastAlertFor(log, "meta", "2026-09")).toEqual({ at: T, status: "exhausted" });
  });

  it("applies a value written before platforms were recorded to every platform", () => {
    /*
     * The old code stored a bare verdict and never said which platform it was
     * about. Read as applying to all of them, so the first run after the change
     * does not repeat yesterday's message.
     */
    const log = readPacingAlertLog("under", T);
    expect(lastAlertFor(log, "meta")).toEqual({ at: T, status: "under" });
    expect(lastAlertFor(log, "google")).toEqual({ at: T, status: "under" });
    expect(lastAlertFor(log, "tiktok")).toEqual({ at: T, status: "under" });
    // With no time beside it, there is no cooldown to apply.
    expect(readPacingAlertLog("under", null)).toEqual({});
  });

  it("reads anything unreadable as nothing said yet", () => {
    expect(readPacingAlertLog(null, T)).toEqual({});
    expect(readPacingAlertLog("{not json", T)).toEqual({});
    expect(readPacingAlertLog("[]", T)).toEqual({});
    expect(
      readPacingAlertLog(
        JSON.stringify({
          meta: { kind: "sideways", at: T.toISOString() },
          google: { kind: "over", at: "not a date" },
          tiktok: { kind: "over", at: T.toISOString() },
          bing: { kind: "under", at: T.toISOString() },
        }),
        T,
      ),
    ).toEqual({ tiktok: { kind: "over", at: T } });
  });

  it("keeps the platforms a message did not mention", () => {
    const log: PacingAlertLog = { google: { kind: "over", at: T } };
    const next = recordPacingAlerts(log, [{ platform: "meta", kind: "under" }], NOW);
    expect(next).toEqual({
      google: { kind: "over", at: T },
      meta: { kind: "under", at: NOW },
    });
  });

  it("🔴 two platforms drifting in opposite directions do NOT take turns every run", () => {
    /*
     * The bug this log exists for. With one verdict for the whole client, Meta
     * "under" was sent, then Google's "over" read as a reversal and was sent,
     * then Meta's "under" read as one again — a message on every run of the
     * 3-hourly schedule. Replayed here run by run, the way the sender does it.
     */
    const metaUnder = pacing({ status: "under", projectedSpend: 2000, projectedVariance: -1100 });
    const googleOver = pacing({ status: "over", projectedSpend: 4200, projectedVariance: 1100 });
    const figures: Record<"meta" | "google", MonthPacing> = { meta: metaUnder, google: googleOver };

    let stored: string | null = null;
    let storedAt: Date | null = null;
    const sentPerRun: number[] = [];

    for (let run = 0; run < 8; run++) {
      const now = new Date(NOW.getTime() + run * 3 * 3_600_000);
      const log = readPacingAlertLog(stored, storedAt);
      const due = (["meta", "google"] as const)
        .map((platform) => ({ platform, d: decide(figures[platform], lastAlertFor(log, platform), now) }))
        .filter(({ d }) => d.send)
        .map(({ platform, d }) => ({ platform, kind: d.kind! }));
      sentPerRun.push(due.length);
      if (due.length > 0) {
        stored = writePacingAlertLog(recordPacingAlerts(log, due, now));
        storedAt = now;
      }
    }

    // Both reported together on the first run, then a day of silence.
    expect(sentPerRun).toEqual([2, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("🔴 still breaks the cooldown when ONE platform reverses", () => {
    const log: PacingAlertLog = {
      meta: { kind: "under", at: new Date(NOW.getTime() - 86_400_000) },
      google: { kind: "over", at: new Date(NOW.getTime() - 86_400_000) },
    };
    const metaNowOver = pacing({ status: "over", projectedSpend: 4200, projectedVariance: 1100 });
    const googleStillOver = pacing({ status: "over", projectedSpend: 4200, projectedVariance: 1100 });
    expect(decide(metaNowOver, lastAlertFor(log, "meta")).send).toBe(true);
    expect(decide(googleStillOver, lastAlertFor(log, "google")).reason).toBe("cooldown");
  });

  it("the first run after the change sends at most the platform the old value did not cover", () => {
    /*
     * A client caught mid flip-flop under the old code: Google's "over" was the
     * last thing stored. Meta is still under — one message about Meta, then the
     * log covers both and the channel goes quiet.
     */
    const metaUnder = pacing({ status: "under", projectedSpend: 2000, projectedVariance: -1100 });
    const googleOver = pacing({ status: "over", projectedSpend: 4200, projectedVariance: 1100 });
    const at = new Date(NOW.getTime() - 3 * 3_600_000);
    const log = readPacingAlertLog("over", at);
    expect(decide(metaUnder, lastAlertFor(log, "meta")).send).toBe(true);
    expect(decide(googleOver, lastAlertFor(log, "google")).reason).toBe("cooldown");
  });
});

describe("a broken sync is not an underspend", () => {
  /*
   * 🔴 The worst message this feature could send. Pacing divides RECORDED spend
   * by the agreed budget, so a pipe that cannot be reached records nothing and
   * looks exactly like an account that stopped delivering. Acting on it means
   * raising the budget on an account that was already spending.
   */
  const drifting = pacing({
    status: "under",
    projectedSpend: 2000,
    projectedVariance: -1100,
  });

  it.each(["unreachable", "never_synced", "backfilling", "not_connected"] as const)(
    "stays silent when the pipe is %s",
    (pipeState) => {
      const d = decide({ ...drifting, pipeState, spendTrusted: false });
      expect(d.send).toBe(false);
      expect(d.reason).toBe("data_untrusted");
    },
  );

  it("still speaks when the figures are merely a few hours behind", () => {
    /*
     * `stale` is trusted on purpose: the last sync succeeded, so the numbers are
     * real and a few hours old, and pacing over a whole month is not moved by
     * that. Withholding on it would blank the panel most of the time on the free
     * cron cadence.
     */
    const d = decide({ ...drifting, pipeState: "stale", spendTrusted: true });
    expect(d.send).toBe(true);
  });

  it("checks trust before it checks the budget", () => {
    // Otherwise a client with no budget and a dead pipe would be reported as a
    // budget problem, sending the operator to the wrong settings page.
    const d = decide({
      ...drifting,
      budget: null,
      status: "no_budget",
      spendTrusted: false,
      pipeState: "unreachable",
    });
    expect(d.reason).toBe("data_untrusted");
  });
});
