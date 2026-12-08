import { describe, it, expect, beforeEach, vi } from "vitest";
import { EMPTY_FUNNEL, EMPTY_ADS, derive, type RevenueTotals } from "@/lib/metrics/compute";
import type { DashboardData } from "@/lib/metrics/dashboard";
import type { MonthPacing } from "@/lib/budgets";
import type { Client } from "@/db/schema";

/**
 * Ask's two lookups, with the dashboard and pacing loaders faked.
 *
 * 🔴 The test this file exists for: the dashboard data the brief is built from
 * carries lead names, emails and phone numbers, and none of them may reach the
 * text the model reads.
 */

const SENTINELS = ["Zebedee Quartermaine", "zebedee@example.com", "+15125550147", "Ottoline Brackenbury"];

function makeData(over: Partial<DashboardData> = {}): DashboardData {
  const funnel = { ...EMPTY_FUNNEL, new_lead: 46, appointment_booked: 12, closed_won: 2 };
  const ads = { ...EMPTY_ADS, spend: 2847.32, impressions: 96_191, linkClicks: 742 };
  const revenue: RevenueTotals = { wonOpps: 2, wonWithValue: 2, revenue: 9600 };
  const current = { label: "Selected range", funnel, ads, derived: derive(funnel, ads, revenue), revenue };
  return {
    platform: "meta",
    client: {
      id: "c1",
      name: "Kugler Vision",
      slug: "kugler",
      timezone: "America/Chicago",
      currency: "USD",
      lastSyncedAt: null,
      firstWebhookAt: null,
    },
    range: { startKey: "2026-11-04", endKey: "2026-12-03", label: "Nov 4 – Dec 3" },
    current,
    previous: current,
    deltas: { spend: 0.489, new_lead: 0.077, cpLead: 0.383 },
    funnel: [],
    daily: [],
    campaigns: [{ campaignName: "LASIK Consult — Austin", spend: 1200, leads: 20, cpLead: 60 }],
    pipelineDistribution: { stages: [], total: 0 },
    // Lead-level rows the dashboard loads for other sections. Never for the brief.
    leads: [{ name: SENTINELS[0], email: SENTINELS[1], phone: SENTINELS[2] }],
    speedToLead: { rows: [{ name: SENTINELS[3], phone: SENTINELS[2] }] },
    heatmap: {} as DashboardData["heatmap"],
    prevDaily: [],
    annotations: [],
    anomalies: { findings: [], judgedDays: 30, testedDays: 30 },
    provisional: { totalRows: 0, provisionalRows: 0, since: null },
    creatives: [],
    creativeLeads: {} as DashboardData["creativeLeads"],
    adLevelSynced: true,
    creativesError: null,
    revenueCoverage: { totalDeals: 2, attributedDeals: 2, recentContactsWithAdId: 5, recentContacts: 10 },
    breakdowns: {} as DashboardData["breakdowns"],
    attributionGap: false,
    leadFilter: { mode: "all", tag: "", total: 46, attributed: 46, tagged: 0, paid: 46 },
    ...over,
  } as unknown as DashboardData;
}

const pacingFixture = (over: Partial<MonthPacing> = {}): MonthPacing => ({
  status: "under",
  budget: 3100,
  spendToDate: 500,
  spendThroughYesterday: 495,
  completeDays: 3,
  daysInMonth: 31,
  daysRemaining: 28,
  expectedToDate: 300,
  paceRatio: 0.55,
  projectedSpend: 1705,
  projectionSource: "forecast",
  projectedVariance: -1395,
  remainingBudget: 2600,
  dailyTargetRemaining: 93,
  monthKey: "2026-12",
  currency: "USD",
  isCurrentMonth: true,
  pipeState: "live",
  spendTrusted: true,
  ...over,
});

const loadDashboard = vi.fn<(...args: unknown[]) => Promise<DashboardData>>(async () => makeData());
vi.mock("@/lib/metrics/dashboard", () => ({
  loadDashboard: (...args: unknown[]) => loadDashboard(...args),
}));

const loadPacing = vi.fn<(...args: unknown[]) => Promise<MonthPacing>>(async () => pacingFixture());
vi.mock("@/lib/budgets", () => ({
  loadPacing: (...args: unknown[]) => loadPacing(...args),
}));

/** The first and last day of ad data held: by default, everything since 2025. */
const getAdDataExtent = vi.fn<(...args: unknown[]) => Promise<{ firstKey: string; lastKey: string } | null>>(
  async () => ({ firstKey: "2025-01-01", lastKey: "2026-12-03" }),
);
vi.mock("@/lib/metrics/queries", () => ({
  getAdDataExtent: (...args: unknown[]) => getAdDataExtent(...args),
}));

const { askTools, runTool, figuresInText, renderPacing, TOOL_PACING, TOOL_PERFORMANCE } = await import("./tools");
const { verifyFigures } = await import("../verify");

const client = { id: "c1", name: "Kugler Vision", timezone: "America/Chicago", agencyId: "a1" } as Client;
const NOW = new Date("2026-12-04T16:00:00Z");
const ctx = { client, platforms: ["meta", "google"] as const, now: NOW };

beforeEach(() => {
  loadDashboard.mockClear();
  loadPacing.mockClear();
  getAdDataExtent.mockReset();
  getAdDataExtent.mockResolvedValue({ firstKey: "2025-01-01", lastKey: "2026-12-03" });
  loadDashboard.mockImplementation(async () => makeData());
  loadPacing.mockImplementation(async () => pacingFixture());
});

describe("the tool definitions", () => {
  it("offers only the platforms this client has", () => {
    const tools = askTools(["meta"]);
    expect(tools.map((t) => t.name)).toEqual([TOOL_PERFORMANCE, TOOL_PACING]);
    for (const t of tools) {
      const props = t.parameters.properties as { platform: { enum: string[] } };
      expect(t.parameters.additionalProperties).toBe(false);
      expect(props.platform.enum).toEqual(["meta"]);
    }
  });
});

describe("get_performance", () => {
  it("loads the dashboard for the period with NO extra sections, and returns the brief", async () => {
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, ctx);
    expect(out.isError).toBe(false);

    const [, opts, platform] = loadDashboard.mock.calls[0] as [Client, { startKey: string; endKey: string; sections: Set<string> }, string];
    expect(opts.startKey).toBe("2026-11-04");
    expect(opts.endKey).toBe("2026-12-03");
    // 🔴 Empty, not absent: absent loads every section, lead lists included.
    expect(opts.sections).toBeInstanceOf(Set);
    expect(opts.sections.size).toBe(0);
    expect(platform).toBe("meta");

    expect(out.text).toContain("PLATFORM: Meta");
    expect(out.text).toContain("PERIOD: the last 30 days — 4 Nov – 3 Dec 2026, 30 days.");
    expect(out.text).toContain("Ad spend: $2,847.32");
    expect(out.source).toEqual({ platform: "meta", platformLabel: "Meta", period: "last_30_days", label: "4 Nov – 3 Dec 2026" });
  });

  it("🔴 never puts a lead's name, email or phone in front of the model", async () => {
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "this_month" }, ctx);
    for (const s of SENTINELS) expect(out.text, s).not.toContain(s);
  });

  it("lets the model repeat what it read: the brief's figures, the text's, and the period's length", async () => {
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, ctx);
    const has = (value: number, kind: string) => out.figures.some((f) => f.value === value && f.kind === kind);
    expect(has(2847.32, "money")).toBe(true);
    expect(has(46, "count")).toBe(true);
    expect(has(30, "count")).toBe(true);
    // The magnitude of a change, which the brief never prints.
    expect(has(48.9, "percent")).toBe(true);
  });

  it("🔴 never lets a date's digits become a figure the model may use", async () => {
    // "4 Nov – 3 Dec 2026": an invented "4 new leads" must not pass because of it.
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, ctx);
    expect(out.figures.some((f) => f.value === 4 && f.label.includes("PERIOD"))).toBe(false);
    expect(out.figures.some((f) => f.value === 3 && f.label.includes("PERIOD"))).toBe(false);
    // Figures are named after their line, for the flag.
    expect(out.figures.find((f) => f.value === 2847.32 && f.label.startsWith("Meta:"))?.label).toBe("Meta: Ad spend");
  });

  it("🔴 says the data does not go back that far, rather than reporting $0, before the first synced day", async () => {
    getAdDataExtent.mockResolvedValue({ firstKey: "2026-09-15", lastKey: "2026-12-03" });
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "2026-06" }, ctx);
    expect(out.text).toContain("NO META AD DATA IS HELD FOR THIS PERIOD — the dashboard holds Meta figures from 15 Sep 2026 onward");
    expect(out.text).toContain("never report zero spend");
  });

  it("says when nothing at all has been synced", async () => {
    getAdDataExtent.mockResolvedValue(null);
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_7_days" }, ctx);
    expect(out.text).toContain("NO META AD DATA IS HELD FOR THIS PERIOD.");
  });

  it("says when the data covers only part of the period", async () => {
    getAdDataExtent.mockResolvedValue({ firstKey: "2026-11-20", lastKey: "2026-12-03" });
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, ctx);
    expect(out.text).toContain("Meta figures are held only from 20 Nov 2026");
    expect(out.text).not.toContain("NO META AD DATA");
  });

  it("claims nothing either way when the extent can't be read", async () => {
    getAdDataExtent.mockRejectedValue(new Error("timeout"));
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, ctx);
    expect(out.isError).toBe(false);
    expect(out.text).not.toContain("AD DATA IS HELD");
  });

  it("🔴 on the 1st, says the month so far is today, and offers no comparison to quote", async () => {
    const first = { ...ctx, now: new Date("2026-12-01T18:00:00Z") };
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "this_month" }, first);
    expect(out.text).toContain("PERIOD: this month so far — 1 Dec 2026, 1 day.");
    expect(out.text).not.toContain("Changes compare");
    expect(out.text).toContain("today is still in progress");
    // The fixture's deltas (+48.9% spend) are dropped: no change to quote against yesterday.
    expect(out.text).not.toContain("vs previous period");
    expect(out.figures.some((f) => f.value === 48.9)).toBe(false);
  });

  it("calls the month that just ended by its name, not 'so far', on the 1st", async () => {
    const first = { ...ctx, now: new Date("2026-12-01T18:00:00Z") };
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "2026-11" }, first);
    expect(out.text).toContain("PERIOD: November 2026 — 1–30 Nov 2026, 30 days.");
  });

  it("🔴 never lets a one-month window's first day become an allowed figure", async () => {
    // "13–19 Dec 2026": an invented "13 appointments" must be flagged.
    const later = { ...ctx, now: new Date("2026-12-20T18:00:00Z") };
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_7_days" }, later);
    expect(out.text).toContain("13–19 Dec 2026");
    expect(out.figures.some((f) => f.value === 13)).toBe(false);
    expect(verifyFigures("Meta, last 7 days: 13 appointments.", out.figures).ok).toBe(false);
    expect(verifyFigures("Meta, 13–19 Dec 2026: 46 leads.", out.figures).ok).toBe(true);
  });

  it("🔴 gives no comparison when the stretch before the period — what changes compare with — was never synced", async () => {
    getAdDataExtent.mockResolvedValue({ firstKey: "2026-10-20", lastKey: "2026-12-03" });
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, ctx);
    expect(out.text).toContain("No change against the 30 days before this period is given");
    expect(out.text).not.toContain("vs previous period");
    expect(out.text).not.toContain("Changes compare");
    // Left out, not only warned about: a quoted "+48.9%" is a flagged figure.
    expect(out.figures.some((f) => f.value === 48.9)).toBe(false);
    expect(verifyFigures("Meta spend rose 48.9% on the previous 30 days.", out.figures).ok).toBe(false);
  });

  it("keeps the comparison when the stretch before the period was synced", async () => {
    getAdDataExtent.mockResolvedValue({ firstKey: "2026-10-05", lastKey: "2026-12-03" });
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, ctx);
    expect(out.text).toContain("vs previous period");
    expect(out.text).toContain("Changes compare with the 30 days before it.");
  });

  it("🔴 flags '$0 spent' for a period with no ad data held, rather than letting it pass", async () => {
    getAdDataExtent.mockResolvedValue(null);
    loadDashboard.mockImplementation(async () =>
      makeData({
        current: { ...makeData().current, ads: { ...makeData().current.ads, spend: 0 } },
      } as Partial<DashboardData>),
    );
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_7_days" }, ctx);
    expect(out.noAdData).toBe(true);
    expect(out.figures.some((f) => f.value === 0 && f.kind === "money")).toBe(false);
    expect(verifyFigures("Meta spent $0 in the last 7 days.", out.figures).ok).toBe(false);
    // The CRM's own zeros stay: they can genuinely be zero for the same period.
    expect(out.figures.some((f) => f.value === 0 && f.kind === "count")).toBe(true);
  });

  it("🔴 warns that Meta's leads are every CRM lead when the client counts them all as Meta's", async () => {
    const all = { ...ctx, client: { ...client, paidLeadFilter: "all" } as Client };
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, all);
    expect(out.text).toContain("Meta's lead count here is EVERY lead in the CRM");
    // Not said with one platform, where there is nothing to double-count against.
    const alone = { ...all, platforms: ["meta"] as const };
    expect((await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, alone)).text).not.toContain(
      "EVERY lead in the CRM",
    );
  });

  it("refuses a platform the client has no account on, without loading anything", async () => {
    const out = await runTool(TOOL_PERFORMANCE, { platform: "tiktok", period: "last_7_days" }, ctx);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("no live tiktok account");
    expect(loadDashboard).not.toHaveBeenCalled();
  });

  it("refuses a period it does not know, naming the ones it does", async () => {
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "since launch" }, ctx);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("last_7_days");
    expect(loadDashboard).not.toHaveBeenCalled();
  });

  it("turns a failed load into a message the model can work around, never a throw", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    loadDashboard.mockRejectedValue(new Error("connection reset"));
    const out = await runTool(TOOL_PERFORMANCE, { platform: "google", period: "last_7_days" }, ctx);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("could not be loaded");
    expect(out.text).not.toContain("connection reset");
    spy.mockRestore();
  });

  it("answers an unknown tool with an error rather than a throw", async () => {
    expect((await runTool("delete_everything", {}, ctx)).isError).toBe(true);
  });
});

describe("get_budget_pacing", () => {
  it("states the budget, the spend, the projection and the daily target", async () => {
    const out = await runTool(TOOL_PACING, { platform: "meta" }, ctx);
    expect(out.isError).toBe(false);
    expect(out.text).toContain("Agreed budget: $3,100");
    expect(out.text).toContain("Projected under budget by: $1,395");
    expect(out.text).toContain("Daily spend that lands on budget: $93");
    expect(out.text).toContain("Verdict: underspending");
    expect(out.source).toMatchObject({ period: "pacing", label: "December 2026 budget" });
    expect(out.figures.some((f) => f.value === 1395 && f.kind === "money")).toBe(true);
  });

  it("🔴 gives no projection, gap, target or verdict when the spend cannot be trusted", () => {
    const text = renderPacing(pacingFixture({ spendTrusted: false, pipeState: "unreachable" }), "meta");
    expect(text).toContain("cannot be trusted");
    expect(text).toContain("Agreed budget: $3,100");
    expect(text).toContain("Recorded spend so far (may be incomplete): $500");
    for (const derived of ["Projected", "Budget left", "Daily spend", "Verdict"]) expect(text).not.toContain(derived);
  });

  it("says a budget needs setting when there is none", () => {
    const text = renderPacing(pacingFixture({ budget: null, status: "no_budget" }), "google");
    expect(text).toContain("No budget is set");
    expect(text).not.toContain("Agreed budget");
  });
});

describe("figuresInText", () => {
  it("reads each number with the kind its marker gives it", () => {
    const f = figuresInText("Spend $1,234.50, CTR 2.4%, ROAS 3.1×, 46 leads, change −12.4% since 2026-10", { label: "x" });
    const pick = (v: number) => f.filter((x) => x.value === v).map((x) => x.kind);
    expect(pick(1234.5)).toEqual(["money"]);
    expect(pick(2.4)).toEqual(["percent"]);
    expect(pick(3.1)).toEqual(["multiple"]);
    expect(pick(46)).toEqual(["count"]);
    expect(pick(12.4)).toEqual(["percent"]);
    // The month key is a date, not a figure.
    expect(pick(10)).toEqual([]);
    expect(pick(2026)).toEqual([]);
  });
});
