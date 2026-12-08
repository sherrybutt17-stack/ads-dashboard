import { describe, expect, it } from "vitest";
import {
  BILLING_STATUSES,
  DEFAULT_PLAN,
  MIN_BILLED_ACCOUNTS,
  PLAN_AI_LIVE,
  aiBullet,
  PLAN_COPY,
  TRIAL,
  VERISPEND_PLAN_IDS,
  billedFrom,
  clientAccountsLabel,
  estimate,
  firstBillAfterTrial,
  firstOfNextMonthUtc,
  formatDay,
  formatShortDay,
  formatUsd,
  isBillingStatus,
  isPlanId,
  statusPill,
  type BillingStatus,
  type PlanOffer,
} from "./verispend-shared";

const utc = (iso: string) => new Date(iso);
const iso = (d: Date) => d.toISOString();
const DAY_MS = 86_400_000;

describe("the shared constants", () => {
  it("matches the spec: 14-day trial, 10 accounts, 10 Ask answers each; Growth preselected; quantity floor 0", () => {
    expect(TRIAL).toEqual({ days: 14, maxClientAccounts: 10, askAnswersPerAccount: 10 });
    expect(DEFAULT_PLAN).toBe("growth");
    expect(MIN_BILLED_ACCOUNTS).toBe(0);
    expect(VERISPEND_PLAN_IDS).toEqual(["starter", "growth", "scale"]);
  });

  it("has copy for every plan, and only Growth carries the Popular badge", () => {
    for (const id of VERISPEND_PLAN_IDS) {
      expect(PLAN_COPY[id].name).toBeTruthy();
      expect(PLAN_COPY[id].bullets.length).toBeGreaterThanOrEqual(2);
    }
    expect(VERISPEND_PLAN_IDS.filter((id) => PLAN_COPY[id].badge)).toEqual(["growth"]);
  });

  it("🔴 sells nothing unbuilt as if it were here: those lines are marked coming soon", () => {
    // The plan page sold analytics connections and AI that did not exist.
    // Each such line must carry `soon` until the feature ships.
    const soon = VERISPEND_PLAN_IDS.flatMap((id) =>
      PLAN_COPY[id].bullets.filter((b) => b.soon).map((b) => `${id}: ${b.text}`),
    );
    expect(soon).toEqual(["growth: Analytics, search and social connections"]);
    expect(PLAN_AI_LIVE).toBe(false);
  });

  it("🔴 sells AI with no unit on Starter and Growth, and in answers on Scale — never 'AI runs'", () => {
    const line = (id: "starter" | "growth" | "scale", n: number) => aiBullet({ id, aiRunsIncluded: n });
    expect(line("starter", 10)).toEqual({
      text: "AI-written weekly and monthly notes for each client",
      soon: true,
    });
    expect(line("growth", 40)).toEqual({
      text: "AI-written notes, plus a monthly report and a Monday brief",
      soon: true,
    });
    expect(line("scale", 100)).toEqual({
      text: "Ask about any client: 100 answers per client account a month",
      soon: true,
    });
    // Nothing counted is shown on the two cheaper plans, whatever Stripe holds.
    for (const id of ["starter", "growth"] as const) {
      expect(line(id, 999).text).not.toMatch(/\d/);
    }
    for (const id of VERISPEND_PLAN_IDS) {
      expect(line(id, 100).text.toLowerCase()).not.toContain("run");
      for (const b of PLAN_COPY[id].bullets) expect(b.text.toLowerCase()).not.toContain("ai run");
    }
  });

  it("recognises plan ids and statuses, and nothing else", () => {
    expect(isPlanId("growth")).toBe(true);
    expect(isPlanId("enterprise")).toBe(false);
    expect(isPlanId(undefined)).toBe(false);
    for (const s of BILLING_STATUSES) expect(isBillingStatus(s)).toBe(true);
    expect(isBillingStatus("archived")).toBe(false);
    expect(isBillingStatus(7)).toBe(false);
  });
});

describe("formatUsd", () => {
  it("drops the cents on whole dollars and keeps them otherwise", () => {
    expect(formatUsd(700)).toBe("$7");
    expect(formatUsd(1200)).toBe("$12");
    expect(formatUsd(150_000)).toBe("$1,500");
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(25)).toBe("$0.25");
    expect(formatUsd(1250)).toBe("$12.50");
  });

  it("always shows cents with { cents: true }", () => {
    expect(formatUsd(6000, { cents: true })).toBe("$60.00");
    expect(formatUsd(150_000, { cents: true })).toBe("$1,500.00");
    expect(formatUsd(25, { cents: true })).toBe("$0.25");
  });
});

describe("formatDay / formatShortDay", () => {
  it("formats in UTC, whatever the server's timezone", () => {
    expect(formatDay("2026-12-01T00:00:00.000Z")).toBe("Dec 1, 2026");
    // 23:59:59 UTC is still the 30th, even where it is already Dec 1 locally.
    expect(formatDay(utc("2026-11-30T23:59:59Z"))).toBe("Nov 30, 2026");
    expect(formatShortDay("2027-01-01T00:00:00Z")).toBe("Jan 1");
    expect(formatShortDay(utc("2026-12-31T12:00:00Z"))).toBe("Dec 31");
  });
});

describe("firstOfNextMonthUtc", () => {
  it("is 00:00 UTC on the 1st of the following month", () => {
    expect(iso(firstOfNextMonthUtc(utc("2026-11-30T12:00:00Z")))).toBe("2026-12-01T00:00:00.000Z");
    expect(iso(firstOfNextMonthUtc(utc("2026-11-01T00:00:00Z")))).toBe("2026-12-01T00:00:00.000Z");
  });

  it("rolls December into January of the next year", () => {
    expect(iso(firstOfNextMonthUtc(utc("2026-12-15T09:30:00Z")))).toBe("2027-01-01T00:00:00.000Z");
    expect(iso(firstOfNextMonthUtc(utc("2026-12-31T23:59:59Z")))).toBe("2027-01-01T00:00:00.000Z");
  });

  it("handles 23:59:59 on a 31st and both kinds of February", () => {
    expect(iso(firstOfNextMonthUtc(utc("2026-10-31T23:59:59Z")))).toBe("2026-11-01T00:00:00.000Z");
    expect(iso(firstOfNextMonthUtc(utc("2026-01-31T23:59:59Z")))).toBe("2026-02-01T00:00:00.000Z");
    expect(iso(firstOfNextMonthUtc(utc("2027-02-28T10:00:00Z")))).toBe("2027-03-01T00:00:00.000Z");
    expect(iso(firstOfNextMonthUtc(utc("2028-02-29T10:00:00Z")))).toBe("2028-03-01T00:00:00.000Z");
    expect(iso(firstOfNextMonthUtc(utc("2028-01-31T23:00:00Z")))).toBe("2028-02-01T00:00:00.000Z");
  });
});

describe("firstBillAfterTrial", () => {
  const trialEndFor = (signup: string) => new Date(utc(signup).getTime() + TRIAL.days * DAY_MS);

  it("signing up on the 1st or the 15th: the trial ends this month, the first bill is the 1st of next", () => {
    expect(iso(firstBillAfterTrial(trialEndFor("2026-11-01T10:00:00Z")))).toBe("2026-12-01T00:00:00.000Z");
    expect(iso(firstBillAfterTrial(trialEndFor("2026-11-15T10:00:00Z")))).toBe("2026-12-01T00:00:00.000Z");
    expect(iso(firstBillAfterTrial(trialEndFor("2026-11-16T23:00:00Z")))).toBe("2026-12-01T00:00:00.000Z");
  });

  it("signing up on the 17th–30th of a 30-day month: the trial ends next month, the first bill is the 1st after that", () => {
    for (let day = 17; day <= 30; day++) {
      const signup = `2026-11-${String(day).padStart(2, "0")}T12:00:00Z`;
      expect(iso(firstBillAfterTrial(trialEndFor(signup))), signup).toBe("2027-01-01T00:00:00.000Z");
    }
  });

  it("signing up on the 17th–31st of December lands in January or February of the next year", () => {
    expect(iso(firstBillAfterTrial(trialEndFor("2026-12-17T12:00:00Z")))).toBe("2027-01-01T00:00:00.000Z");
    for (let day = 18; day <= 31; day++) {
      const signup = `2026-12-${String(day).padStart(2, "0")}T12:00:00Z`;
      expect(iso(firstBillAfterTrial(trialEndFor(signup))), signup).toBe("2027-02-01T00:00:00.000Z");
    }
  });

  it("is firstOfNextMonthUtc of the trial end", () => {
    const end = utc("2027-02-10T05:00:00Z");
    expect(firstBillAfterTrial(end).getTime()).toBe(firstOfNextMonthUtc(end).getTime());
  });
});

describe("billedFrom", () => {
  it("a client added before the plan started is billed from the first bill", () => {
    expect(iso(billedFrom(utc("2026-11-03T10:00:00Z"), utc("2026-12-01T00:00:00Z")))).toBe("2026-12-01T00:00:00.000Z");
  });

  it("a client added during the trial is billed from the first bill after the trial", () => {
    expect(iso(billedFrom(utc("2026-11-20T10:00:00Z"), utc("2027-01-01T00:00:00Z")))).toBe("2027-01-01T00:00:00.000Z");
  });

  it("a client added after the first bill is billed from the next 1st", () => {
    expect(iso(billedFrom(utc("2027-01-15T10:00:00Z"), utc("2027-01-01T00:00:00Z")))).toBe("2027-02-01T00:00:00.000Z");
    expect(iso(billedFrom(utc("2027-01-01T00:00:00Z"), utc("2027-01-01T00:00:00Z")))).toBe("2027-02-01T00:00:00.000Z");
  });

  it("with no first bill known, it is the 1st after it was added", () => {
    expect(iso(billedFrom(utc("2026-12-31T23:59:59Z"), null))).toBe("2027-01-01T00:00:00.000Z");
  });
});

describe("statusPill", () => {
  const table: Array<[BillingStatus, string, string]> = [
    ["needs_plan", "No plan yet", "neutral"],
    ["trialing", "Free trial", "accent"],
    ["active", "Active", "good"],
    ["past_due", "Past due", "bad"],
    ["unpaid", "Unpaid", "bad"],
    ["paused", "Paused", "warn"],
    ["canceled", "Ended", "neutral"],
    ["incomplete", "Confirming", "warn"],
    ["incomplete_expired", "Not started", "neutral"],
  ];

  it.each(table)("%s → %s (%s)", (status, label, tone) => {
    expect(statusPill(status, null)).toEqual({ label, tone });
  });

  it("covers every status", () => {
    expect(table.map(([s]) => s).sort()).toEqual([...BILLING_STATUSES].sort());
  });

  it("an active plan that is set to end reads 'Ends {date}', in warn", () => {
    expect(statusPill("active", "2026-12-31T00:00:00.000Z")).toEqual({ label: "Ends Dec 31", tone: "warn" });
  });
});

describe("estimate", () => {
  const growth: PlanOffer = {
    id: "growth",
    name: "Growth",
    priceId: "price_growth",
    unitAmount: 1200,
    aiRunsIncluded: 40,
    maxRunsPerAccount: 120,
  };

  const scale: PlanOffer = { ...growth, id: "scale", name: "Scale", unitAmount: 1800, aiRunsIncluded: 100 };

  it("is accounts × price, with answers on Scale only", () => {
    expect(estimate(growth, 5)).toEqual({ monthly: 6000, answers: null });
    expect(estimate(growth, 1)).toEqual({ monthly: 1200, answers: null });
    expect(estimate(scale, 5)).toEqual({ monthly: 9000, answers: 500 });
  });

  it("never goes below zero and counts whole accounts only", () => {
    expect(estimate(growth, 0)).toEqual({ monthly: 0, answers: null });
    expect(estimate(growth, -3)).toEqual({ monthly: 0, answers: null });
    expect(estimate(growth, 2.7)).toEqual({ monthly: 2400, answers: null });
    expect(estimate(scale, 2.7)).toEqual({ monthly: 3600, answers: 200 });
  });
});

describe("clientAccountsLabel", () => {
  it("is singular for one and plural otherwise", () => {
    expect(clientAccountsLabel(1)).toBe("1 client account");
    expect(clientAccountsLabel(5)).toBe("5 client accounts");
    expect(clientAccountsLabel(0)).toBe("0 client accounts");
  });
});
