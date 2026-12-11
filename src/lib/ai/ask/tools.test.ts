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
/** Whether yesterday's ad data is still half a day: by default, it is in. */
const yesterdayStillLoading = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => false);
const getLastSpendDays = vi.fn<(...args: unknown[]) => Promise<Map<string, { last: string; days: number; first: string | null }>>>(
  async () => new Map(),
);
const getLastSpendDay = vi.fn<(...args: unknown[]) => Promise<{ dateKey: string; spend: number } | null>>(async () => ({
  dateKey: "2026-12-03",
  spend: 112.94,
}));
const getLastSyncAttempt = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
  status: "success",
  startedAt: new Date("2026-12-04T12:10:00Z"),
}));
const getSyncCoverage = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ days: new Set(), through: "2026-12-03" }));
vi.mock("@/lib/metrics/queries", () => ({
  getAdDataExtent: (...args: unknown[]) => getAdDataExtent(...args),
  yesterdayStillLoading: (...args: unknown[]) => yesterdayStillLoading(...args),
  getLastSpendDays: (...args: unknown[]) => getLastSpendDays(...args),
  getLastSpendDay: (...args: unknown[]) => getLastSpendDay(...args),
  getLastSyncAttempt: (...args: unknown[]) => getLastSyncAttempt(...args),
  getSyncCoverage: (...args: unknown[]) => getSyncCoverage(...args),
}));
const getPlatformResults = vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []);
const getMetaAdIdentity = vi.fn<(...args: unknown[]) => Promise<Map<string, unknown>>>(async () => new Map());
vi.mock("@/lib/metrics/board-queries", () => ({
  getPlatformResults: (...args: unknown[]) => getPlatformResults(...args),
  getMetaAdIdentity: (...args: unknown[]) => getMetaAdIdentity(...args),
}));
const platformCurrencyAndSync = vi.fn<(...args: unknown[]) => Promise<{ currency: string; syncedAt: Date | null }>>(async () => ({
  currency: "USD",
  syncedAt: new Date("2026-12-04T15:30:00Z"),
}));
vi.mock("@/lib/metrics/currency", () => ({
  platformCurrencyAndSync: (...args: unknown[]) => platformCurrencyAndSync(...args),
}));
vi.mock("@/db", () => ({ db: {} }));

const {
  askTools,
  runTool,
  figuresInText,
  renderPacing,
  TOOL_ADS,
  TOOL_AUDIENCE,
  TOOL_CALCULATE,
  TOOL_CAMPAIGNS,
  TOOL_PACING,
  TOOL_PERFORMANCE,
  TOOL_STATUS,
} = await import("./tools");
const { verifyFigures } = await import("../verify");

const client = { id: "c1", name: "Kugler Vision", timezone: "America/Chicago", agencyId: "a1" } as Client;
const NOW = new Date("2026-12-04T16:00:00Z");
const ctx = { client, platforms: ["meta", "google"] as const, now: NOW };

beforeEach(() => {
  loadDashboard.mockClear();
  loadPacing.mockClear();
  getAdDataExtent.mockReset();
  getAdDataExtent.mockResolvedValue({ firstKey: "2025-01-01", lastKey: "2026-12-03" });
  yesterdayStillLoading.mockReset();
  yesterdayStillLoading.mockResolvedValue(false);
  loadDashboard.mockImplementation(async () => makeData());
  loadPacing.mockImplementation(async () => pacingFixture());
});

describe("the tool definitions", () => {
  it("offers only the platforms this client has", () => {
    const tools = askTools(["meta"]);
    expect(tools.map((t) => t.name)).toEqual([
      TOOL_PERFORMANCE,
      TOOL_CAMPAIGNS,
      TOOL_ADS,
      TOOL_AUDIENCE,
      TOOL_PACING,
      TOOL_STATUS,
      TOOL_CALCULATE,
    ]);
    for (const t of tools) {
      expect(t.parameters.additionalProperties).toBe(false);
      // Strict function calling: every property is required.
      expect(t.parameters.required.sort()).toEqual(Object.keys(t.parameters.properties).sort());
      const props = t.parameters.properties as { platform?: { enum: string[] } };
      if (props.platform) expect(props.platform.enum).toEqual(["meta"]);
    }
  });

  it("offers ads only where ads are held, and audience splits only with Meta", () => {
    const google = askTools(["google"]).map((t) => t.name);
    expect(google).not.toContain(TOOL_ADS);
    expect(google).not.toContain(TOOL_AUDIENCE);
    const both = askTools(["google", "tiktok"]);
    const ads = both.find((t) => t.name === TOOL_ADS)!;
    expect((ads.parameters.properties as { platform: { enum: string[] } }).platform.enum).toEqual(["tiktok"]);
  });

  it("offers no platform lookups at all to a client with no ad account", () => {
    expect(askTools([]).map((t) => t.name)).toEqual([TOOL_STATUS, TOOL_CALCULATE]);
  });

  it("tells the model every way a period can be written", () => {
    const period = (askTools(["meta"])[0].parameters.properties as { period: { description: string } }).period.description;
    for (const p of ["yesterday", "today", "this_week", "last_week", "YYYY-MM-DD..YYYY-MM-DD", "Monday to Sunday"]) {
      expect(period, p).toContain(p);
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

  it("🔴 says an account that has never synced hasn't synced — not that the data doesn't go back that far", async () => {
    getAdDataExtent.mockResolvedValue(null);
    platformCurrencyAndSync.mockResolvedValueOnce({ currency: "USD", syncedAt: null });
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_7_days" }, ctx);
    expect(out.text).toContain("THIS META ACCOUNT HAS NEVER SYNCED");
    expect(out.text).toContain("Say the Meta account hasn't synced yet");
    expect(out.text).not.toContain("Say the data does not go back that far");
    expect(out.noAdData).toBe(true);
  });

  it("says an account that synced with nothing to record has no ad activity recorded", async () => {
    getAdDataExtent.mockResolvedValue(null);
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_7_days" }, ctx);
    expect(out.text).toContain("NO META AD FIGURES ARE RECORDED FOR THIS CLIENT AT ALL: the account has synced");
    expect(out.text).not.toContain("NEVER SYNCED");
    expect(out.text).not.toContain("Say the data does not go back that far");
    expect(out.noAdData).toBe(true);
  });

  it("claims neither when the sync record can't be read", async () => {
    getAdDataExtent.mockResolvedValue(null);
    platformCurrencyAndSync.mockRejectedValueOnce(new Error("timeout"));
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_7_days" }, ctx);
    expect(out.isError).toBe(false);
    expect(out.text).toContain("NO META AD FIGURES ARE RECORDED FOR THIS CLIENT AT ALL.");
    expect(out.text).not.toContain("NEVER SYNCED");
    expect(out.text).not.toContain("has synced");
  });

  it("🔴 says when the data covers only part of the period, and gives no change against the unsynced days before it", async () => {
    getAdDataExtent.mockResolvedValue({ firstKey: "2026-11-20", lastKey: "2026-12-03" });
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, ctx);
    expect(out.text).toContain("Meta figures are held only from 20 Nov 2026");
    expect(out.text).toContain("Do not compare with the previous period");
    expect(out.text).not.toContain("NO META AD DATA");
    // The fixture's +48.9% spend would be measured against days with nothing recorded.
    expect(out.text).not.toContain("Changes compare");
    expect(out.text).not.toContain("vs previous period");
    expect(out.figures.some((f) => f.value === 48.9)).toBe(false);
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

  it("🔴 ends on the last whole day while yesterday's data is still loading", async () => {
    /*
     * A US client's yesterday is half a day of spend until the morning's sync.
     * Counted whole, "the last 7 days" read low and its last day was called a
     * collapse (10 Dec 2026).
     */
    yesterdayStillLoading.mockResolvedValue(true);
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_7_days" }, ctx);
    expect(loadDashboard.mock.calls[0][1]).toMatchObject({ startKey: "2026-11-26", endKey: "2026-12-02" });
    expect(out.text).toContain("PERIOD: the last 7 days — 26 Nov – 2 Dec 2026, 7 days.");
    expect(out.text).toContain("Dec 3 is left out because its Meta data is still loading: say the figures run to Dec 2.");
    expect(out.text).toContain("Changes compare with the 7 days before it.");
    expect(out.source?.label).toBe("26 Nov – 2 Dec 2026");
    expect(yesterdayStillLoading).toHaveBeenCalledWith("c1", "America/Chicago", "meta", NOW);
  });

  it("ends the month so far a day sooner, and keeps a finished month whole", async () => {
    yesterdayStillLoading.mockResolvedValue(true);
    const month = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "this_month" }, ctx);
    expect(month.text).toContain("PERIOD: this month so far — 1–2 Dec 2026, 2 days.");

    // On the 1st, November's last day is yesterday: still the whole of November,
    // but its half-loaded day is named and nothing is compared across it.
    const first = { ...ctx, now: new Date("2026-12-01T18:00:00Z") };
    loadDashboard.mockImplementation(async () =>
      makeData({ incompleteFrom: "2026-11-30", range: { startKey: "2026-11-01", endKey: "2026-11-30", label: "Nov 1 – Nov 30" } }),
    );
    const november = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "2026-11" }, first);
    expect(november.text).toContain("PERIOD: November 2026 — 1–30 Nov 2026, 30 days.");
    expect(november.text).toContain("The figures from Nov 30 on are not complete yet");
    expect(november.text).not.toContain("vs previous period");
  });

  it("asks nothing about loading for a period that ended long ago", async () => {
    await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "2026-10" }, ctx);
    expect(yesterdayStillLoading).not.toHaveBeenCalled();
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

  it("answers for yesterday alone, and says why there is no change when it is still loading", async () => {
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "yesterday" }, ctx);
    expect(loadDashboard.mock.calls[0][1]).toMatchObject({ startKey: "2026-12-03", endKey: "2026-12-03" });
    expect(out.text).toContain("PERIOD: yesterday — 3 Dec 2026, 1 day. Changes compare with the day before it.");

    // Still loading: yesterday is NOT swapped for another day — it is what was asked.
    loadDashboard.mockClear();
    yesterdayStillLoading.mockResolvedValue(true);
    loadDashboard.mockImplementation(async () => makeData({ incompleteFrom: "2026-12-03" }));
    const loading = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "yesterday" }, ctx);
    expect(loadDashboard.mock.calls[0][1]).toMatchObject({ startKey: "2026-12-03", endKey: "2026-12-03" });
    expect(loading.text).toContain("The figures from Dec 3 on are not complete yet");
    expect(loading.text).not.toContain("Changes compare");
  });

  it("answers for any range of dates", async () => {
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "2026-11-02..2026-11-08" }, ctx);
    expect(loadDashboard.mock.calls[0][1]).toMatchObject({ startKey: "2026-11-02", endKey: "2026-11-08" });
    expect(out.text).toContain("PERIOD: Monday 2 Nov 2026 to Sunday 8 Nov 2026 — 2–8 Nov 2026, 7 days.");
    expect(out.source).toMatchObject({ period: "2026-11-02..2026-11-08", label: "2–8 Nov 2026" });
  });

  it("says why a range was refused", async () => {
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "2026-12-01..2026-12-25" }, ctx);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("reaches past today");
  });

  it("works out cost per click, cost per 1,000 impressions and the average day's spend", async () => {
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, ctx);
    // $2,847.32 over 742 link clicks, 96,191 impressions and 30 days.
    expect(out.text).toContain("Cost per link click: $3.84");
    expect(out.text).toContain("Cost per 1,000 impressions (CPM): $29.60");
    expect(out.text).toContain("Average spend per day, over the 30 days: $94.91");
    expect(verifyFigures("Meta's CPC was $3.84 and its CPM $29.60, about $94.91 a day.", out.figures).ok).toBe(true);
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

describe("the lookups beyond the headline figures", () => {
  const counts = { new_lead: 20, appointment_booked: 8, showed: 3, closed_won: 1 };
  const costs = { new_lead: { cost: 60, conversions: 20 }, appointment_booked: { cost: 150, conversions: 8 }, showed: { cost: 400, conversions: 3 }, closed_won: { cost: 1200, conversions: 1 } };
  const withCampaigns = () =>
    makeData({
      campaignStages: {
        rows: [
          {
            campaignId: "c-a",
            campaignName: "LASIK Consult — Austin",
            platform: "meta",
            spend: 1200,
            impressions: 48_000,
            linkClicks: 600,
            counts,
            costs,
            adsets: [
              {
                adsetId: "s1",
                adsetName: "Broad",
                spend: 1200,
                impressions: 48_000,
                linkClicks: 600,
                metaLeads: 18,
                result: null,
                counts,
                costs,
                ads: [
                  { adId: "ad1", adName: "Surgeon video", spend: 1200, impressions: 48_000, linkClicks: 600, metaLeads: 18, result: { label: "Website leads", count: 18, costPer: 66.67, decimals: 0 }, counts, costs },
                ],
              },
            ],
          },
        ],
        options: [],
        defaultStage: "appointment_booked",
        adsetSplit: { since: "2025-01-01", partial: false },
      },
      keepKill: { stage: null, stageReason: "", assessments: [], judged: 0 },
      tiktokCreatives: [],
      breakdowns: {
        totalSpend: 2847.32,
        everSynced: true,
        singleDay: false,
        groups: [
          {
            key: "gender",
            segments: [
              { value: "female", spend: 1500, impressions: 50_000, linkClicks: 400, leads: 30, shareOfSegmented: 0.6, cpLead: 50, benchmark: { verdict: "none" }, reach: null },
              { value: "male", spend: 1000, impressions: 40_000, linkClicks: 300, leads: 10, shareOfSegmented: 0.4, cpLead: 100, benchmark: { verdict: "none" }, reach: null },
            ],
            segmentedSpend: 2500,
            segmentedLeads: 40,
            cpLead: 62.5,
            unsegmentedSpend: 347.32,
            missing: false,
          },
        ],
      },
    } as unknown as Partial<DashboardData>);

  beforeEach(() => {
    loadDashboard.mockImplementation(async () => withCampaigns());
    getLastSpendDays.mockReset();
    getLastSpendDays.mockResolvedValue(
      new Map([
        ["c-a", { last: "2026-12-03", days: 60, first: "2026-10-05" }],
        ["ad1", { last: "2026-11-20", days: 40, first: "2026-10-05" }],
      ]),
    );
    getPlatformResults.mockResolvedValue([]);
    getMetaAdIdentity.mockResolvedValue(new Map());
  });

  it("get_campaigns over a partly held period says so, with no comparison to warn about", async () => {
    getAdDataExtent.mockResolvedValue({ firstKey: "2026-11-20", lastKey: "2026-12-03" });
    const out = await runTool(TOOL_CAMPAIGNS, { platform: "meta", period: "last_30_days" }, ctx);
    expect(out.text).toContain("Meta figures are held only from 20 Nov 2026");
    expect(out.text).not.toContain("Do not compare");
  });

  it("get_campaigns lists every campaign with its CRM stages and whether it is running", async () => {
    const out = await runTool(TOOL_CAMPAIGNS, { platform: "meta", period: "last_30_days" }, ctx);
    expect(out.isError).toBe(false);
    expect(out.text).toContain("PERIOD: the last 30 days — 4 Nov – 3 Dec 2026, 30 days.");
    expect(out.text).toContain("- LASIK Consult — Austin [running (last spend 3 Dec 2026)]");
    expect(out.text).toContain("8 appointments ($150.00 each)");
    expect(getLastSpendDays).toHaveBeenCalledWith("c1", "meta", "campaign");
    expect(out.source).toMatchObject({ platform: "meta", period: "last_30_days" });
    for (const s of SENTINELS) expect(out.text, s).not.toContain(s);
  });

  it("🔴 loads the dashboard once when one question asks for the same period twice", async () => {
    const shared = { ...ctx, cache: new Map<string, Promise<unknown>>() };
    await Promise.all([
      runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, shared),
      runTool(TOOL_CAMPAIGNS, { platform: "meta", period: "last_30_days" }, shared),
      runTool(TOOL_AUDIENCE, { period: "last_30_days", split: "gender" }, shared),
    ]);
    expect(loadDashboard).toHaveBeenCalledTimes(1);
  });

  it("get_ads names the ads, says an ad that stopped spending has stopped, and refuses Google", async () => {
    const out = await runTool(TOOL_ADS, { platform: "meta", period: "last_30_days", sort_by: "cost_per_result" }, ctx);
    expect(out.text).toContain("- Surgeon video (in LASIK Consult — Austin › Broad) [NOT RUNNING: last spend 20 Nov 2026, nothing since]");
    expect(out.text).toContain("Results: 18 website leads at $66.67 each");
    expect(getMetaAdIdentity).toHaveBeenCalledWith("c1", ["ad1"]);
    expect(getLastSpendDays).toHaveBeenCalledWith("c1", "meta", "ad", ["ad1"]);

    const google = await runTool(TOOL_ADS, { platform: "google", period: "last_30_days", sort_by: "spend" }, ctx);
    expect(google.isError).toBe(true);
    expect(google.text).toContain("no ad-level figures for Google");
  });

  it("get_audience splits Meta's figures, with Meta's own leads", async () => {
    const out = await runTool(TOOL_AUDIENCE, { period: "last_30_days", split: "gender" }, ctx);
    expect(out.text).toContain("- female: $1,500.00 spend (60.0% of the split spend)");
    expect(out.text).toContain("NOT the CRM's");
    expect(loadDashboard.mock.calls[0][2]).toBe("meta");
  });

  it("get_data_status says how fresh each platform's figures are, and when the CRM last spoke", async () => {
    const withCrm = {
      ...ctx,
      client: { ...client, ghlLocationId: "loc1", lastWebhookAt: new Date("2026-12-04T15:50:00Z"), lastMetaReconciledAt: new Date("2026-12-04T12:10:00Z") } as Client,
    };
    const out = await runTool(TOOL_STATUS, {}, withCrm);
    expect(out.isError).toBe(false);
    expect(out.text).toContain("Meta:\n- Figures last refreshed: 4 Dec, 9:30 am (30 minutes ago)");
    expect(out.text).toContain("- Complete through: 3 Dec 2026 (yesterday) — up to date");
    expect(out.text).toContain("- Last day with any spend: yesterday, 3 Dec 2026 ($112.94 that day)");
    expect(out.text).toContain("Google:");
    expect(out.text).toContain("- Last update received: 4 Dec, 9:50 am (10 minutes ago)");
    expect(out.source).toMatchObject({ platform: "all", period: "status" });
    expect(out.figures.some((f) => f.value === 112.94 && f.kind === "money")).toBe(true);
  });

  it("🔴 get_data_status says an account that has never synced hasn't — and claims nothing when it can't tell", async () => {
    getAdDataExtent.mockResolvedValue(null);
    platformCurrencyAndSync.mockResolvedValueOnce({ currency: "USD", syncedAt: null });
    const metaOnly = { ...ctx, platforms: ["meta"] as const };
    const never = await runTool(TOOL_STATUS, {}, metaOnly);
    expect(never.text).toContain("Meta:\n- NEVER SYNCED: the account is connected, but no figures have ever been loaded for it.");

    // Synced, with nothing recorded: a different sentence.
    const empty = await runTool(TOOL_STATUS, {}, metaOnly);
    expect(empty.text).toContain("- No ad figures recorded at all: the account has synced");
    expect(empty.text).not.toContain("NEVER SYNCED");

    // The sync time unread: never-synced is not claimed.
    platformCurrencyAndSync.mockRejectedValueOnce(new Error("timeout"));
    const unread = await runTool(TOOL_STATUS, {}, metaOnly);
    expect(unread.text).not.toContain("NEVER SYNCED");
    expect(unread.text).toContain("- Figures last refreshed: unknown");

    // The extent unread: neither is claimed.
    getAdDataExtent.mockRejectedValue(new Error("timeout"));
    const unknown = await runTool(TOOL_STATUS, {}, metaOnly);
    expect(unknown.text).not.toContain("NEVER SYNCED");
    expect(unknown.text).not.toContain("No ad figures recorded");
  });

  it("one failed read costs one line of the status, not the answer", async () => {
    getLastSpendDay.mockRejectedValueOnce(new Error("timeout"));
    const out = await runTool(TOOL_STATUS, {}, ctx);
    expect(out.isError).toBe(false);
    expect(out.text).toContain("Last day with any spend: none on record");
  });
});

describe("calculate, inside a question", () => {
  it("🔴 works only from figures a lookup returned", async () => {
    const allowed: { value: number; kind: "money" | "count" | "percent" | "multiple"; label: string }[] = [];
    const asked = { ...ctx, figures: () => allowed, currencies: new Set<string>() };
    // Nothing looked up yet: the spend is not a figure anyone returned.
    const early = await runTool(TOOL_CALCULATE, { expression: "2847.32 / 30", unit: "money" }, asked);
    expect(early.isError).toBe(true);

    const perf = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, asked);
    allowed.push(...perf.figures);
    const out = await runTool(TOOL_CALCULATE, { expression: "2847.32 / 46", unit: "money" }, asked);
    expect(out.isError).toBe(false);
    expect(out.text).toContain("RESULT: $61.90");
    expect(out.text).toContain("Using: 2847.32 = Ad spend; 46 = Leads");
    expect(out.figures).toEqual([{ value: 2847.32 / 46, kind: "money", label: "calculation: 2847.32 / 46", currency: "USD" }]);
    expect(verifyFigures("That is $61.90 a lead.", out.figures).ok).toBe(true);
  });

  it("never adds money in two currencies — and works on one platform's money when two are held", async () => {
    const figures = [
      { value: 10, kind: "money" as const, label: "Meta: Ad spend", currency: "USD" },
      { value: 20, kind: "money" as const, label: "Google: Ad spend", currency: "CAD" },
      { value: 5, kind: "count" as const, label: "Meta: Leads" },
    ];
    const asked = { ...ctx, figures: () => figures, currencies: new Set(["USD", "CAD"]) };
    const mixed = await runTool(TOOL_CALCULATE, { expression: "10 + 20", unit: "money" }, asked);
    expect(mixed.isError).toBe(true);
    expect(mixed.text).toContain("mixes money in USD and CAD");
    const meta = await runTool(TOOL_CALCULATE, { expression: "10 / 5", unit: "money" }, asked);
    expect(meta.isError).toBe(false);
    expect(meta.text).toContain("RESULT: $2.00");
    expect(meta.figures[0]).toMatchObject({ value: 2, kind: "money", currency: "USD" });
  });

  it("tags every money figure a lookup returns with its currency", async () => {
    const out = await runTool(TOOL_PERFORMANCE, { platform: "meta", period: "last_30_days" }, ctx);
    const money = out.figures.filter((f) => f.kind === "money");
    expect(money.length).toBeGreaterThan(0);
    expect(money.every((f) => f.currency === "USD")).toBe(true);
  });
});
