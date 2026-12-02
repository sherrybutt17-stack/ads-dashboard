import { describe, it, expect } from "vitest";
import {
  dueAt,
  isDue,
  lastCompletePeriod,
  lastPassedPeriod,
  nextPeriod,
  periodLabel,
  periodsSince,
  previousPeriod,
  sendTime,
  startPointer,
  upcomingSend,
} from "./schedule";

const TZ = "America/Los_Angeles";
/** 9am Pacific on Monday 2026-08-03. August 2026 starts on a Saturday. */
const MON_9AM = new Date("2026-08-03T16:00:00Z");

describe("lastCompletePeriod — weekly", () => {
  it("on Monday morning, returns the week that just ended", () => {
    const p = lastCompletePeriod("weekly", TZ, MON_9AM);
    expect(p.startKey).toBe("2026-07-27"); // Monday
    expect(p.endKey).toBe("2026-08-02"); // Sunday
  });

  it("🔴 runs Monday to Sunday, not Sunday to Saturday", () => {
    /*
     * Not a preference. A Sunday-start week splits every weekend across two
     * reports, which makes the weekday-vs-weekend comparison §6.18 shows is
     * real impossible to read — and a business says "last week" meaning the
     * working week that just finished.
     */
    const p = lastCompletePeriod("weekly", TZ, MON_9AM);
    const start = new Date(`${p.startKey}T00:00:00Z`).getUTCDay();
    const end = new Date(`${p.endKey}T00:00:00Z`).getUTCDay();
    expect(start).toBe(1); // Monday
    expect(end).toBe(0); // Sunday
  });

  it("🔴 never returns a period that has not finished", () => {
    // Midweek, the answer is still last week — not "this week so far", which
    // would be three days wearing a week's label.
    const wed = new Date("2026-08-05T16:00:00Z");
    const p = lastCompletePeriod("weekly", TZ, wed);
    expect(p.endKey).toBe("2026-08-02");
    expect(p.endKey < "2026-08-05").toBe(true);
  });

  it("on Sunday, the week that just ended is the PREVIOUS one", () => {
    // Sunday is still in progress until it ends, so it cannot be reported on.
    const sun = new Date("2026-08-02T16:00:00Z");
    const p = lastCompletePeriod("weekly", TZ, sun);
    expect(p.endKey).toBe("2026-07-26");
  });

  it("spans exactly seven days", () => {
    const p = lastCompletePeriod("weekly", TZ, MON_9AM);
    const days =
      (Date.parse(`${p.endKey}T00:00:00Z`) - Date.parse(`${p.startKey}T00:00:00Z`)) /
        86_400_000 +
      1;
    expect(days).toBe(7);
  });

  it("🔴 resolves the week in the CLIENT's timezone, not the server's", () => {
    /*
     * 06:00Z on Monday is still Sunday evening in Los Angeles, so the two zones
     * disagree about which week just ended. Getting this wrong sends a report
     * a day early to half the book.
     */
    const earlyMon = new Date("2026-08-03T06:00:00Z");
    expect(lastCompletePeriod("weekly", "Europe/London", earlyMon).endKey).toBe(
      "2026-08-02",
    );
    expect(lastCompletePeriod("weekly", TZ, earlyMon).endKey).toBe("2026-07-26");
  });
});

describe("lastCompletePeriod — monthly", () => {
  it("returns the whole previous calendar month", () => {
    const p = lastCompletePeriod("monthly", TZ, MON_9AM);
    expect(p.startKey).toBe("2026-07-01");
    expect(p.endKey).toBe("2026-07-31");
    expect(p.label).toBe("July 2026");
  });

  it("handles a short month", () => {
    const march = new Date("2026-03-04T16:00:00Z");
    const p = lastCompletePeriod("monthly", TZ, march);
    expect(p.startKey).toBe("2026-02-01");
    expect(p.endKey).toBe("2026-02-28");
  });

  it("crosses a year boundary", () => {
    const jan = new Date("2026-01-05T16:00:00Z");
    const p = lastCompletePeriod("monthly", TZ, jan);
    expect(p.startKey).toBe("2025-12-01");
    expect(p.endKey).toBe("2025-12-31");
  });

  it("on the last day of a month, still reports the month before", () => {
    const eom = new Date("2026-08-31T16:00:00Z");
    expect(lastCompletePeriod("monthly", TZ, eom).endKey).toBe("2026-07-31");
  });
});

describe("isDue", () => {
  const base = {
    enabled: true,
    cadence: "weekly" as const,
    timezone: TZ,
    sendHour: 8,
    lastSentKey: null,
  };

  it("is due after the send hour, for a period never sent", () => {
    const v = isDue(base, MON_9AM);
    expect(v.due).toBe(true);
    if (v.due) expect(v.period.endKey).toBe("2026-08-02");
  });

  it("is not due before the send hour", () => {
    // 6am Pacific.
    const early = new Date("2026-08-03T13:00:00Z");
    expect(isDue(base, early)).toEqual({ due: false, reason: "too_early" });
  });

  it("🔴 uses >= on the hour, so an hourly cron cannot skip a week", () => {
    /*
     * A cron firing at 08:59 and again at 10:01 never observes hour 9. Sending
     * an hour late is a much smaller failure than never sending at all.
     */
    const late = new Date("2026-08-03T21:00:00Z"); // 2pm local
    expect(isDue(base, late).due).toBe(true);
  });

  it("is not due when disabled, whatever the clock says", () => {
    expect(isDue({ ...base, enabled: false }, MON_9AM)).toEqual({
      due: false,
      reason: "disabled",
    });
  });

  it("🔴 does not send the same period twice", () => {
    // The cron may fire many times in the window. Idempotency starts here.
    const v = isDue({ ...base, lastSentKey: "2026-08-02" }, MON_9AM);
    expect(v).toEqual({ due: false, reason: "already_sent" });
  });

  it("does not resend when the stored key is NEWER than the current period", () => {
    // Clock skew, or a manual send from the future. Never re-send backwards.
    expect(isDue({ ...base, lastSentKey: "2026-09-06" }, MON_9AM).due).toBe(false);
  });

  it("sends again once a new period completes", () => {
    const nextWeek = new Date("2026-08-10T16:00:00Z");
    const v = isDue({ ...base, lastSentKey: "2026-08-02" }, nextWeek);
    expect(v.due).toBe(true);
    if (v.due) expect(v.period.endKey).toBe("2026-08-09");
  });

  describe("🔴 a missed run sends ONE report, not a backlog", () => {
    it("names the periods it skipped rather than sending them", () => {
      /*
       * Three weeks of downtime. Sending all three puts two reports nobody can
       * act on into the inbox alongside the one that matters, and devalues it.
       * The gap is reported instead, so it is visible rather than papered over.
       */
      const threeWeeksLater = new Date("2026-08-24T16:00:00Z");
      const v = isDue({ ...base, lastSentKey: "2026-08-02" }, threeWeeksLater);
      expect(v.due).toBe(true);
      if (!v.due) return;
      expect(v.period.endKey).toBe("2026-08-23");
      expect(v.skipped.map((p) => p.endKey)).toEqual(["2026-08-09", "2026-08-16"]);
    });

    it("skips nothing when the schedule is running normally", () => {
      const v = isDue({ ...base, lastSentKey: "2026-07-26" }, MON_9AM);
      expect(v.due && v.skipped).toEqual([]);
    });

    it("skips nothing on a first-ever send", () => {
      // No history is not a backlog. A new client should not be told that
      // fifty-one weeks were missed.
      const v = isDue(base, MON_9AM);
      expect(v.due && v.skipped).toEqual([]);
    });
  });
});

describe("periodsSince", () => {
  it("is empty when the last send is the current period", () => {
    expect(periodsSince("weekly", TZ, MON_9AM, "2026-08-02")).toEqual([]);
  });

  it("returns oldest first", () => {
    const out = periodsSince("weekly", TZ, new Date("2026-08-24T16:00:00Z"), "2026-08-02");
    expect(out.map((p) => p.endKey)).toEqual([
      "2026-08-09",
      "2026-08-16",
      "2026-08-23",
    ]);
  });

  it("🔴 is bounded, so an abandoned schedule cannot walk back forever", () => {
    const out = periodsSince("weekly", TZ, MON_9AM, null);
    expect(out.length).toBeLessThanOrEqual(12);
  });

  it("bounds monthly the same way", () => {
    const out = periodsSince("monthly", TZ, MON_9AM, null);
    expect(out.length).toBeLessThanOrEqual(12);
  });
});

/* ------------------------------------------------------------------ *
 * Send times, and switching a schedule on (Dec 2026)
 * ------------------------------------------------------------------ */

const CHI = "America/Chicago";

describe("sendTime", () => {
  it("a week's email is due the Monday after it, at the send hour on the client's clock", () => {
    const week = lastCompletePeriod("weekly", CHI, new Date("2026-12-01T19:04:29Z"));
    expect(week.endKey).toBe("2026-11-29");
    // 09:00 in Chicago in winter (UTC-6).
    expect(sendTime(week, CHI, 9).toISOString()).toBe("2026-11-30T15:00:00.000Z");
  });

  it("a month's email is due on the 1st", () => {
    const month = lastCompletePeriod("monthly", CHI, new Date("2026-12-02T20:00:00Z"));
    expect(month.label).toBe("November 2026");
    expect(sendTime(month, CHI, 9).toISOString()).toBe("2026-12-01T15:00:00.000Z");
  });

  it("🔴 keeps the local hour across a clock change", () => {
    // US summer time starts Sunday 8 March 2026: the Monday after is UTC-5.
    const before = { startKey: "2026-02-23", endKey: "2026-03-01", key: "2026-03-01", label: "" };
    const after = { startKey: "2026-03-02", endKey: "2026-03-08", key: "2026-03-08", label: "" };
    expect(sendTime(before, CHI, 9).toISOString()).toBe("2026-03-02T15:00:00.000Z");
    expect(sendTime(after, CHI, 9).toISOString()).toBe("2026-03-09T14:00:00.000Z");
  });
});

describe("🔴 the Dec 2026 email: a schedule switched on during a Tuesday", () => {
  /*
   * What happened. A weekly schedule, 09:00 Chicago, was switched on on
   * Tuesday 1 December. At the next cron run (19:04Z, 13:04 in Chicago) the
   * old rule saw "last complete week, never sent, past 09:00 today" and
   * emailed 23–29 Nov — a day and four hours after the Monday 09:00 it was
   * for, and just after midnight on Wednesday for the agency reading it.
   */
  const SWITCHED_ON = new Date("2026-12-01T17:00:00Z"); // Tue 11:00 in Chicago
  const AT_19_04 = new Date("2026-12-01T19:04:29Z"); // the run that sent it
  const pointer = startPointer(
    { before: null, after: { enabled: true, cadence: "weekly", sendHour: 9 }, timezone: CHI },
    SWITCHED_ON,
  );
  const opts = { enabled: true, cadence: "weekly" as const, timezone: CHI, sendHour: 9, lastSentKey: pointer };

  it("the old rule's verdict: with no pointer, that run found last week due", () => {
    // Still the behaviour for a send time the cron MISSED — which is why
    // switching on has to set a pointer rather than leave it empty.
    expect(isDue({ ...opts, lastSentKey: null }, AT_19_04).due).toBe(true);
  });

  it("switching on marks last week done, so that run sends nothing", () => {
    expect(pointer).toBe("2026-11-29");
    expect(isDue(opts, AT_19_04)).toEqual({ due: false, reason: "already_sent" });
  });

  it("the first email is the next Monday at 09:00, and not a minute before", () => {
    expect(isDue(opts, new Date("2026-12-07T14:59:00Z"))).toEqual({ due: false, reason: "too_early" });
    const v = isDue(opts, new Date("2026-12-07T15:00:00Z"));
    expect(v.due).toBe(true);
    if (!v.due) return;
    expect(v.period.startKey).toBe("2026-11-30");
    expect(v.period.endKey).toBe("2026-12-06");
    // Switching on is not an outage: nothing is named as skipped.
    expect(v.skipped).toEqual([]);
  });

  it("and the panel says so, with a date and a time", () => {
    const next = upcomingSend(opts, new Date("2026-12-02T20:00:00Z"));
    expect(next.at.toISOString()).toBe("2026-12-07T15:00:00.000Z");
    expect(next.period.label).toBe("30 Nov – 6 Dec 2026");
    expect(next.overdue).toBe(false);
  });
});

describe("startPointer", () => {
  const TUE = new Date("2026-12-01T17:00:00Z");
  const weekly9 = { enabled: true, cadence: "weekly" as const, sendHour: 9 };

  it("switching an existing schedule on starts it at the next send time", () => {
    expect(
      startPointer(
        { before: { enabled: false, cadence: "weekly", lastSentKey: null }, after: weekly9, timezone: CHI },
        TUE,
      ),
    ).toBe("2026-11-29");
  });

  it("🔴 switched on Monday BEFORE the send hour, last week still goes that morning", () => {
    const mon7am = new Date("2026-11-30T13:00:00Z");
    const pointer = startPointer({ before: null, after: weekly9, timezone: CHI }, mon7am);
    expect(pointer).toBe("2026-11-22");
    const v = isDue(
      { enabled: true, cadence: "weekly", timezone: CHI, sendHour: 9, lastSentKey: pointer },
      new Date("2026-11-30T15:00:00Z"),
    );
    expect(v.due && v.period.endKey).toBe("2026-11-29");
  });

  it("switched on Monday AFTER the send hour, it waits for the next Monday", () => {
    const mon10am = new Date("2026-11-30T16:00:00Z");
    expect(startPointer({ before: null, after: weekly9, timezone: CHI }, mon10am)).toBe("2026-11-29");
  });

  it("🔴 turning a weekly schedule monthly does not email last month at once", () => {
    const wed = new Date("2026-12-02T20:00:00Z");
    const pointer = startPointer(
      {
        before: { enabled: true, cadence: "weekly", lastSentKey: "2026-11-29" },
        after: { enabled: true, cadence: "monthly", sendHour: 9 },
        timezone: CHI,
      },
      wed,
    );
    expect(pointer).toBe("2026-11-30");
    const monthly = { enabled: true, cadence: "monthly" as const, timezone: CHI, sendHour: 9, lastSentKey: pointer };
    expect(isDue(monthly, wed)).toEqual({ due: false, reason: "already_sent" });
    expect(upcomingSend(monthly, wed).at.toISOString()).toBe("2027-01-01T15:00:00.000Z");
  });

  it("changing only the hour, or saving a schedule already on, moves nothing", () => {
    expect(
      startPointer(
        {
          before: { enabled: true, cadence: "weekly", lastSentKey: "2026-11-22" },
          after: { ...weekly9, sendHour: 15 },
          timezone: CHI,
        },
        TUE,
      ),
    ).toBe("2026-11-22");
    expect(
      startPointer(
        { before: { enabled: true, cadence: "weekly", lastSentKey: null }, after: weekly9, timezone: CHI },
        TUE,
      ),
    ).toBeNull();
  });

  it("switching off, or saving while off, moves nothing", () => {
    expect(
      startPointer(
        {
          before: { enabled: true, cadence: "weekly", lastSentKey: "2026-11-22" },
          after: { ...weekly9, enabled: false },
          timezone: CHI,
        },
        TUE,
      ),
    ).toBe("2026-11-22");
    expect(startPointer({ before: null, after: { ...weekly9, enabled: false }, timezone: CHI }, TUE)).toBeNull();
  });

  it("🔴 adding the first recipient to a schedule already on counts as switching it on", () => {
    /*
     * On with nobody to send to sends nothing (the cron answers "no
     * recipients") and the pointer stays put. Without this, adding the address
     * on a Wednesday would email last week at the next run.
     */
    const wed = new Date("2026-12-09T20:00:00Z");
    const pointer = startPointer(
      {
        before: { enabled: true, cadence: "weekly", lastSentKey: "2026-11-29", hasRecipients: false },
        after: { ...weekly9, hasRecipients: true },
        timezone: CHI,
      },
      wed,
    );
    expect(pointer).toBe("2026-12-06");
    expect(isDue({ enabled: true, cadence: "weekly", timezone: CHI, sendHour: 9, lastSentKey: pointer }, wed)).toEqual({
      due: false,
      reason: "already_sent",
    });
    // Saved on but with nobody to send to is not a start.
    expect(
      startPointer({ before: null, after: { ...weekly9, hasRecipients: false }, timezone: CHI }, wed),
    ).toBeNull();
  });

  it("never moves the pointer backwards", () => {
    expect(
      startPointer(
        { before: { enabled: false, cadence: "monthly", lastSentKey: "2026-11-30" }, after: weekly9, timezone: CHI },
        TUE,
      ),
    ).toBe("2026-11-30");
  });
});

describe("isDue — on the period's send time, not the hour of whatever day it is", () => {
  const base = { enabled: true, cadence: "weekly" as const, timezone: TZ, sendHour: 8 };

  it("🔴 a Monday the cron missed goes on Tuesday at the send hour — not overnight", () => {
    // Late is better than never, but a report that missed its Monday goes at
    // the send hour of the next day, not at 06:00 because a run came by.
    const missed = { ...base, lastSentKey: "2026-07-26" };
    expect(isDue(missed, new Date("2026-08-04T13:00:00Z"))).toEqual({ due: false, reason: "too_early" });
    const v = isDue(missed, new Date("2026-08-04T15:00:00Z")); // Tue 08:00 in LA
    expect(v.due && v.period.endKey).toBe("2026-08-02");
  });

  it("🔴 a send that failed is retried in the send day, then at the send hour — never at 03:00", () => {
    // Weekly 09:00 Chicago; Monday's send failed, so the pointer stayed put.
    const failed = { enabled: true, cadence: "weekly" as const, timezone: CHI, sendHour: 9, lastSentKey: "2026-11-29" };
    expect(isDue(failed, new Date("2026-12-07T23:00:00Z")).due).toBe(true); // Mon 17:00: same day
    expect(isDue(failed, new Date("2026-12-08T09:00:00Z"))).toEqual({ due: false, reason: "too_early" }); // Tue 03:00
    expect(isDue(failed, new Date("2026-12-08T15:00:00Z")).due).toBe(true); // Tue 09:00
    expect(dueAt(lastCompletePeriod("weekly", CHI, new Date("2026-12-08T09:00:00Z")), CHI, 9, new Date("2026-12-08T09:00:00Z")).toISOString()).toBe(
      "2026-12-08T15:00:00.000Z",
    );
  });

  it("a monthly is not due on the 1st before the send hour, and is after it", () => {
    const monthly = { ...base, cadence: "monthly" as const, lastSentKey: "2026-06-30" };
    expect(isDue(monthly, new Date("2026-08-01T14:59:00Z"))).toEqual({ due: false, reason: "too_early" });
    const v = isDue(monthly, new Date("2026-08-01T15:00:00Z"));
    expect(v.due && v.period.label).toBe("July 2026");
  });

  it("🔴 manual: Send now sends at once, whatever the hour or the pointer", () => {
    const early = new Date("2026-08-03T13:00:00Z"); // Monday 06:00 in LA
    expect(isDue({ ...base, lastSentKey: null }, early)).toEqual({ due: false, reason: "too_early" });
    const v = isDue({ ...base, lastSentKey: "2026-08-02" }, early, "manual");
    expect(v.due && v.period.endKey).toBe("2026-08-02");
  });
});

describe("upcomingSend", () => {
  const base = { cadence: "weekly" as const, timezone: TZ, sendHour: 8 };

  it("after a send, the next is the following Monday", () => {
    const next = upcomingSend({ ...base, lastSentKey: "2026-08-02" }, MON_9AM);
    expect(next.period.endKey).toBe("2026-08-09");
    expect(next.at.toISOString()).toBe("2026-08-10T15:00:00.000Z");
    expect(next.overdue).toBe(false);
  });

  it("a late send waiting for the next day's send hour reads as that time, not overdue", () => {
    const tue6am = new Date("2026-08-04T13:00:00Z");
    const next = upcomingSend({ ...base, lastSentKey: "2026-07-26" }, tue6am);
    expect(next.period.endKey).toBe("2026-08-02");
    expect(next.at.toISOString()).toBe("2026-08-04T15:00:00.000Z");
    expect(next.overdue).toBe(false);
  });

  it("a due send still waiting for a run reads as overdue", () => {
    const next = upcomingSend({ ...base, lastSentKey: "2026-07-26" }, MON_9AM);
    expect(next.period.endKey).toBe("2026-08-02");
    expect(next.overdue).toBe(true);
  });

  it("lastPassedPeriod is last week from the send hour on Monday, the week before until then", () => {
    expect(lastPassedPeriod("weekly", TZ, 8, MON_9AM).endKey).toBe("2026-08-02");
    expect(lastPassedPeriod("weekly", TZ, 8, new Date("2026-08-03T13:00:00Z")).endKey).toBe("2026-07-26");
  });
});

describe("period arithmetic and labels", () => {
  it("nextPeriod undoes previousPeriod, labels included, across a year end", () => {
    for (const now of [MON_9AM, new Date("2027-01-04T16:00:00Z")]) {
      for (const cadence of ["weekly", "monthly"] as const) {
        const p = lastCompletePeriod(cadence, TZ, now);
        expect(nextPeriod(cadence, previousPeriod(cadence, p))).toEqual(p);
      }
    }
  });

  it("labels a stored period the way its email did", () => {
    expect(periodLabel("2026-11-01", "2026-11-30")).toBe("November 2026");
    expect(periodLabel("2026-11-23", "2026-11-29")).toBe("23 Nov – 29 Nov 2026");
    expect(periodLabel("2026-12-28", "2027-01-03")).toBe("28 Dec – 3 Jan 2027");
    expect(periodLabel("2026-02-01", "2026-02-28")).toBe("February 2026");
  });
});
