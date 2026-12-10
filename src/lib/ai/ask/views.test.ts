import { describe, it, expect, vi } from "vitest";
import { EMPTY_FUNNEL } from "@/lib/metrics/compute";
import type { DashboardData } from "@/lib/metrics/dashboard";
import type { CampaignStageRow, CostStage } from "@/lib/metrics/campaign-stages";
import type { MetaAdIdentity } from "@/lib/metrics/board-queries";
import { figuresInText } from "./tools";
import { verifyFigures } from "../verify";
import {
  agoLabel,
  clockLabel,
  renderAds,
  renderAudience,
  renderCampaigns,
  renderDataStatus,
  runningNote,
  type CrmStatus,
  type PlatformStatus,
} from "./views";
import type { SpendRecency } from "@/lib/metrics/queries";

// `figuresInText` lives beside the lookups, which import the database client.
vi.mock("@/db", () => ({ db: {} }));

/**
 * Ask's lists: campaigns, ads, audience splits, and how fresh the data is.
 * Pure, from fixtures shaped like the dashboard's own data.
 */

const TODAY = "2026-12-11";

function stage(
  counts: Partial<Record<CostStage, number>>,
  spend: number,
): { counts: Record<CostStage, number>; costs: Record<CostStage, { cost: number | null; conversions: number }> } {
  const full: Record<CostStage, number> = { new_lead: 0, appointment_booked: 0, showed: 0, closed_won: 0, ...counts };
  const costs = Object.fromEntries(
    (Object.keys(full) as CostStage[]).map((s) => [s, { cost: full[s] > 0 ? spend / full[s] : null, conversions: full[s] }]),
  ) as Record<CostStage, { cost: number | null; conversions: number }>;
  return { counts: full, costs };
}

function campaign(id: string, name: string, spend: number, counts: Partial<Record<CostStage, number>>, adsets?: CampaignStageRow["adsets"]): CampaignStageRow {
  return {
    campaignId: id,
    campaignName: name,
    platform: "meta",
    spend,
    impressions: spend * 40,
    linkClicks: Math.round(spend / 2),
    ...stage(counts, spend),
    adsets,
  };
}

function makeData(over: Partial<DashboardData> = {}): DashboardData {
  return {
    platform: "meta",
    client: { id: "c1", name: "Lakeside Vision", slug: "k", timezone: "America/Chicago", currency: "USD", lastSyncedAt: null, firstWebhookAt: null },
    range: { startKey: "2026-11-11", endKey: "2026-12-10", label: "11 Nov – 10 Dec 2026" },
    current: { funnel: { ...EMPTY_FUNNEL, new_lead: 30, appointment_booked: 10, showed: 4, closed_won: 1 } },
    campaignStages: {
      rows: [
        campaign("c-a", "LASIK — Broad", 1200, { new_lead: 20, appointment_booked: 8, showed: 3, closed_won: 1 }),
        campaign("c-b", "Cataract — Retarget", 400, { new_lead: 10, appointment_booked: 2, showed: 1 }),
      ],
      options: [],
      defaultStage: "appointment_booked",
      adsetSplit: { since: "2026-09-01", partial: false },
    },
    keepKill: {
      stage: "appointment_booked",
      stageReason: "Judged on cost per appointment (10 in this period), not on cost per lead.",
      judged: 2,
      assessments: [
        { id: "c-a", name: "LASIK — Broad", spend: 1200, conversions: 8, costPer: 150, benchmarkCostPer: 200, pWorse: 0.1, verdict: "keep", reason: "Books appointments for $150 each against $200 elsewhere." },
        { id: "c-b", name: "Cataract — Retarget", spend: 400, conversions: 2, costPer: 200, benchmarkCostPer: 150, pWorse: 0.2, verdict: "scale", reason: "Cheap clicks, room to grow." },
      ],
    },
    adLevelSynced: true,
    tiktokCreatives: [],
    breakdowns: { groups: [], totalSpend: 1600, everSynced: true, singleDay: false },
    ...over,
  } as unknown as DashboardData;
}

/** Spent every day of the last 60 up to `last`. */
const daily = (last: string): SpendRecency => ({ last, days: 60, first: "2026-10-12" });

describe("whether something is running", () => {
  it("allows two days for yesterday's data to arrive", () => {
    expect(runningNote(daily("2026-12-10"), TODAY)).toBe("running (last spend 10 Dec 2026)");
    expect(runningNote(daily("2026-12-09"), TODAY)).toBe("running (last spend 9 Dec 2026)");
    expect(runningNote(daily("2026-12-08"), TODAY)).toBe("NOT RUNNING: last spend 8 Dec 2026, nothing since");
    expect(runningNote(undefined, TODAY)).toBe("NOT RUNNING: no spend on record");
  });

  it("🔴 reads a pay-per-lead campaign by its own rhythm: three quiet days are its normal", () => {
    // Google Local Services: charged on 20 of the last 60 days, last on 7 Dec (10 Dec 2026, real data).
    const lsa: SpendRecency = { last: "2026-12-07", days: 20, first: "2026-10-13" };
    expect(runningNote(lsa, TODAY)).toBe("running, though it spends only on some days (20 of the last 60) — last spend 7 Dec 2026");
    // Quiet for far longer than its rhythm: stopped.
    expect(runningNote({ ...lsa, last: "2026-11-20" }, TODAY)).toBe("NOT RUNNING: last spend 20 Nov 2026, nothing since");
    // Never more than two weeks of grace, however rarely it spends.
    expect(runningNote({ last: "2026-11-24", days: 2, first: "2026-10-12" }, TODAY)).toContain("NOT RUNNING");
  });
});

describe("get_campaigns' list", () => {
  const lastSpend = new Map<string, SpendRecency>([
    ["c-a", daily("2026-12-10")],
    ["c-b", daily("2026-11-20")],
  ]);

  it("gives every campaign its delivery, results, CRM stages with costs, verdict and whether it runs", () => {
    const text = renderCampaigns({
      data: makeData(),
      results: new Map([["c-a", { label: "Website leads", count: 18, costPer: 66.67, decimals: 0 as const }]]),
      lastSpend,
      today: TODAY,
    });
    expect(text).toContain("2 campaigns in this period, highest spend first.");
    expect(text).toContain("Judged on cost per appointment");
    const broad = text.split("\n").find((l) => l.startsWith("- LASIK — Broad"))!;
    expect(broad).toContain("[running (last spend 10 Dec 2026)]");
    expect(broad).toContain("$1,200.00 spend, 48,000 impressions, 600 link clicks, CTR 1.25%, $2.00 per click");
    expect(broad).toContain("Results: 18 website leads at $66.67 each");
    expect(broad).toContain("CRM: 20 leads ($60.00 each), 8 appointments ($150.00 each), 3 shows ($400.00 each), 1 closed deal ($1,200.00 each)");
    expect(broad).toContain("Keep or stop: Keep — Books appointments for $150 each");
  });

  it("🔴 says a stopped campaign is stopped, and that its verdict is not advice to scale it", () => {
    const text = renderCampaigns({ data: makeData(), results: new Map(), lastSpend, today: TODAY });
    const retarget = text.split("\n").find((l) => l.startsWith("- Cataract — Retarget"))!;
    expect(retarget).toContain("[NOT RUNNING: last spend 20 Nov 2026, nothing since]");
    expect(retarget).toContain("Keep or stop: Scale — Cheap clicks, room to grow. (this describes the period; the campaign is not running now, so do not suggest scaling it)");
  });

  it("leaves out a stage nothing is mapped to, and every CRM count when no CRM counts", () => {
    const unmapped = renderCampaigns({
      data: makeData({ mappedStages: ["new_lead", "appointment_booked", "closed_won"], current: { funnel: { ...EMPTY_FUNNEL, new_lead: 30, appointment_booked: 10, closed_won: 1 } } } as unknown as Partial<DashboardData>),
      results: new Map(),
      lastSpend: null,
      today: TODAY,
    });
    expect(unmapped).not.toContain("shows");
    expect(unmapped).toContain("8 appointments");

    const noCrm = renderCampaigns({
      data: makeData({ client: { ...makeData().client, crmConnected: false } }),
      results: new Map(),
      lastSpend: null,
      today: TODAY,
    });
    expect(noCrm).not.toContain("CRM:");
    // No last-spend reading: nothing is said either way.
    expect(noCrm).not.toContain("running");
  });

  it("blanks the cost of a lead when appointments outnumber the leads recorded", () => {
    const text = renderCampaigns({
      data: makeData({ current: { funnel: { ...EMPTY_FUNNEL, new_lead: 2, appointment_booked: 10 } } } as unknown as Partial<DashboardData>),
      results: new Map(),
      lastSpend: null,
      today: TODAY,
    });
    expect(text).toContain("CRM: 20 leads, 8 appointments ($150.00 each)");
  });

  it("shows the leads with no campaign as such — never as a stopped campaign", () => {
    const rows = [...makeData().campaignStages.rows, { ...campaign("", "Unattributed", 0, { new_lead: 1, appointment_booked: 2 }), impressions: 0, linkClicks: 0 }];
    const text = renderCampaigns({
      data: makeData({ campaignStages: { ...makeData().campaignStages, rows } }),
      results: new Map(),
      lastSpend,
      today: TODAY,
    });
    const line = text.split("\n").find((l) => l.startsWith("- Unattributed"))!;
    expect(line).toBe(
      "- Unattributed (leads that carry no campaign of this platform, so no spend): CRM: 1 lead, 2 appointments, 0 shows, 0 closed deals",
    );
    expect(line).not.toContain("RUNNING");
  });

  it("names the first 25 and sums up the rest", () => {
    const rows = Array.from({ length: 30 }, (_, i) => campaign(`c${i}`, `Campaign ${i}`, 100 - i, { new_lead: 1 }));
    const text = renderCampaigns({
      data: makeData({ campaignStages: { ...makeData().campaignStages, rows } }),
      results: new Map(),
      lastSpend: null,
      today: TODAY,
    });
    expect(text.split("\n").filter((l) => l.startsWith("- Campaign"))).toHaveLength(25);
    // 75 + 74 + 73 + 72 + 71
    expect(text).toContain("… and 5 more campaigns with $365.00 spend between them, not listed.");
  });
});

describe("get_ads' list", () => {
  const ad = (adId: string, adName: string, spend: number, result: number | null, leads: number) => ({
    adId,
    adName,
    spend,
    impressions: spend * 50,
    linkClicks: Math.round(spend / 3),
    metaLeads: result,
    result: result ? { label: "Website leads", count: result, costPer: spend / result, decimals: 0 as const } : null,
    ...stage({ new_lead: leads }, spend),
  });
  const adsets = [
    {
      adsetId: "s1",
      adsetName: "Broad 25-55",
      spend: 900,
      impressions: null,
      linkClicks: null,
      metaLeads: null,
      result: null,
      ...stage({}, 900),
      ads: [ad("ad1", "Video — surgeon", 600, 12, 9), ad("ad2", "Image — price", 300, 2, 1), ad("ad3", "Carousel", 50, null, 0), { ...ad("", "", 0, null, 3) }],
    },
  ];
  const data = makeData({
    campaignStages: { ...makeData().campaignStages, rows: [campaign("c-a", "LASIK — Broad", 950, { new_lead: 13 }, adsets)] },
  });
  const identity = new Map<string, MetaAdIdentity>([
    ["ad2", { adId: "ad2", adName: "Image — price", creativeKey: "i:1", creativeType: "image", title: "LASIK from $1,999", body: null, hasThumbnail: true, videoLengthSeconds: null, status: "PAUSED", learningStage: null, previewLink: null }],
  ]);

  it("ranks by cost per result, cheapest first, leaving out ads with no result to rank", () => {
    const text = renderAds({ data, sortBy: "cost_per_result", identity, lastSpend: null, today: TODAY });
    const lines = text.split("\n").filter((l) => l.startsWith("- "));
    expect(lines.map((l) => l.split(" (in")[0])).toEqual(["- Video — surgeon", "- Image — price"]);
    expect(lines[0]).toContain("Results: 12 website leads at $50.00 each");
    expect(lines[0]).toContain("CRM: 9 leads ($66.67 each)");
    expect(lines[1]).toContain("switched off");
    expect(lines[1]).toContain('headline "LASIK from $1,999"');
    expect(text).toContain("1 other ad is not ranked here: no figure to rank by.");
    // The remainder row — CRM leads with no ad recorded — is not an ad.
    expect(text).not.toContain("(unnamed ad)");
  });

  it("🔴 never ranks one kind of result against another", () => {
    // 10 Dec 2026, real data: a $0.17 profile visit was ranked above every website lead.
    const visits = { ...ad("ad9", "IG boost", 2, null, 0), result: { label: "Profile visit view", count: 9, costPer: 0.22, decimals: 0 as const } };
    const mixed = makeData({
      results: { type: { label: "Website leads" } },
      campaignStages: {
        ...data.campaignStages,
        rows: [campaign("c-a", "LASIK — Broad", 952, { new_lead: 13 }, [{ ...adsets[0], ads: [...adsets[0].ads, visits] }])],
      },
    } as unknown as Partial<DashboardData>);
    const text = renderAds({ data: mixed, sortBy: "cost_per_result", identity: null, lastSpend: null, today: TODAY });
    expect(text).toContain(
      "Ranked on website leads only, the account's main result. 1 ad counts a different result (profile visit view) and is left out",
    );
    expect(text).not.toContain("- IG boost");
    expect(text.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.split(" (in")[0])).toEqual(["- Video — surgeon", "- Image — price"]);
  });

  it("says when the ad-level history starts after the period does", () => {
    const early = makeData({
      ...data,
      range: { startKey: "2026-08-01", endKey: "2026-08-31", label: "Aug" },
      campaignStages: { ...data.campaignStages },
    });
    expect(renderAds({ data: early, sortBy: "spend", identity: null, lastSpend: null, today: TODAY })).toContain(
      "Ad-level figures are held from 1 Sep 2026 only",
    );
  });

  it("🔴 never says 'no ad spent' for a period before ad-level history began", () => {
    const early = makeData({ ...data, range: { startKey: "2026-07-01", endKey: "2026-07-31", label: "Jul" } });
    const text = renderAds({ data: early, sortBy: "spend", identity: null, lastSpend: null, today: TODAY });
    expect(text).toContain("Ad-level figures are held from 1 Sep 2026 only, after this period ends, so no ad can be named for it");
    expect(text).not.toContain("No ad spent");
    // TikTok: from its own first ad day, which the lookup passes in.
    const tiktok = makeData({ platform: "tiktok", tiktokCreatives: [], range: { startKey: "2026-07-01", endKey: "2026-07-31", label: "Jul" } } as Partial<DashboardData>);
    expect(renderAds({ data: tiktok, sortBy: "spend", identity: null, lastSpend: null, today: TODAY, adLevelSince: "2026-10-26" })).toContain(
      "held from 26 Oct 2026 only, after this period ends",
    );
  });

  it("says TikTok's ad figures are missing, rather than that nothing ran, when they could not be read", () => {
    const failed = makeData({ platform: "tiktok", tiktokCreatives: [], creativesError: "timeout" } as Partial<DashboardData>);
    expect(renderAds({ data: failed, sortBy: "spend", identity: null, lastSpend: null, today: TODAY })).toContain("could not be loaded");
    const never = makeData({ platform: "tiktok", tiktokCreatives: [], adLevelSynced: false } as Partial<DashboardData>);
    expect(renderAds({ data: never, sortBy: "spend", identity: null, lastSpend: null, today: TODAY })).toContain("never been synced");
  });

  it("says plainly when there is nothing at ad level to give", () => {
    expect(renderAds({ data: makeData({ adLevelSynced: false }), sortBy: "spend", identity: null, lastSpend: null, today: TODAY })).toContain(
      "never been synced",
    );
    expect(renderAds({ data: makeData({ platform: "google" }), sortBy: "spend", identity: null, lastSpend: null, today: TODAY })).toContain(
      "Use get_campaigns instead",
    );
  });

  it("reads TikTok's ads by the asset they show, with TikTok's own results", () => {
    const tiktok = makeData({
      platform: "tiktok",
      tiktokCreatives: [
        {
          creativeKey: "v:9",
          creativeType: "video",
          adName: "Dr. Q&A",
          adText: "Ask the surgeon",
          callToAction: null,
          videoSeconds: 20,
          pictureRef: null,
          adCount: 2,
          adgroupCount: 1,
          campaignNames: ["Leads — TikTok"],
          totals: { spend: 250, impressions: 40000, clicks: 300, conversions: 0 },
          uncollectedDays: 0,
          results: { type: { label: "Leads", decimals: 0 }, count: 25, costPer: 10, otherTypes: 0 },
        },
      ],
    } as unknown as Partial<DashboardData>);
    const text = renderAds({ data: tiktok, sortBy: "results", identity: null, lastSpend: new Map([["v:9", daily("2026-12-10")]]), today: TODAY });
    expect(text).toContain("- Dr. Q&A (in Leads — TikTok) [running (last spend 10 Dec 2026)]");
    expect(text).toContain("Results: 25 leads at $10.00 each");
    expect(text).toContain("TikTok ads carry no CRM counts");
  });
});

describe("get_audience's splits", () => {
  const seg = (value: string, spend: number, leads: number, benchmark: object = { verdict: "none" }) => ({
    value,
    spend,
    impressions: spend * 30,
    linkClicks: spend / 4,
    leads,
    shareOfSegmented: null,
    cpLead: leads ? spend / leads : null,
    benchmark,
    reach: null,
  });
  const data = makeData({
    breakdowns: {
      totalSpend: 1600,
      everSynced: true,
      singleDay: false,
      groups: [
        {
          key: "placement",
          segments: [seg("Instagram · Reels", 500, 10), seg("Facebook · Feed", 600, 6), seg("Instagram · Feed", 300, 5)],
          segmentedSpend: 1400,
          segmentedLeads: 21,
          cpLead: 66.67,
          unsegmentedSpend: 200,
          missing: false,
        },
        {
          key: "age",
          segments: [seg("25-34", 700, 14, { verdict: "cheaper", gap: -0.31 }), seg("55-64", 300, 0, { verdict: "no_leads", expectedLeads: 4 })],
          segmentedSpend: 1000,
          segmentedLeads: 14,
          cpLead: 71.43,
          unsegmentedSpend: 600,
          missing: false,
        },
      ],
    },
  } as unknown as Partial<DashboardData>);

  it("adds placements up by app, so Facebook and Instagram can be set side by side", () => {
    const text = renderAudience(data, "app");
    expect(text).toContain("- Instagram: $800.00 spend (57.1% of the split spend)");
    expect(text).toContain("15 leads at $53.33 each");
    expect(text).toContain("- Facebook: $600.00 spend (42.9% of the split spend)");
    // Instagram first: it spent more.
    expect(text.indexOf("- Instagram")).toBeLessThan(text.indexOf("- Facebook"));
  });

  it("says these are Meta's leads, that small groups are left out, and which groups stand out", () => {
    const text = renderAudience(data, "age");
    expect(text).toContain("Leads here are Meta's own count of every kind of lead, NOT the CRM's");
    expect(text).toContain("these add up to $1,000.00 of the $1,600.00 spent; $600.00 is not split");
    expect(text).toContain("cheaper per lead than the average here (-31%)");
    expect(text).toContain("no leads, where about 4 would be expected at the average cost");
  });

  it("says so when the groups add up to the whole spend", () => {
    const whole = makeData({
      breakdowns: {
        totalSpend: 1000,
        everSynced: true,
        singleDay: false,
        groups: [{ key: "gender", segments: [seg("female", 600, 6), seg("male", 400, 2)], segmentedSpend: 1000, segmentedLeads: 8, cpLead: 125, unsegmentedSpend: 0, missing: false }],
      },
    } as unknown as Partial<DashboardData>);
    const text = renderAudience(whole, "gender");
    expect(text).toContain("These groups add up to the whole $1,000.00 spent.");
    expect(text).not.toContain("Never add them up");
  });

  it("is Meta's only, and says when nothing has been synced", () => {
    expect(renderAudience(makeData({ platform: "google" }), "age")).toContain("Facebook / Meta only");
    expect(renderAudience(makeData({ breakdowns: { groups: [], totalSpend: 0, everSynced: false, singleDay: false } }), "age")).toContain(
      "never been synced",
    );
    expect(renderAudience(data, "region")).toContain("No region split is held for this period.");
  });
});

describe("get_data_status", () => {
  const NOW = new Date("2026-12-11T15:40:00Z"); // 9:40 am in Chicago
  const tz = "America/Chicago";
  const meta = (over: Partial<PlatformStatus> = {}): PlatformStatus => ({
    label: "Meta",
    syncedAt: new Date("2026-12-11T15:12:00Z"),
    reconciledAt: new Date("2026-12-11T12:10:00Z"),
    through: "2026-12-10",
    firstKey: "2026-09-15",
    lastSpend: { dateKey: "2026-12-10", spend: 112.94 },
    currency: "USD",
    lastAttempt: { status: "success", startedAt: new Date("2026-12-11T15:12:00Z") },
    ...over,
  });
  const status = (platforms: PlatformStatus[], crm: CrmStatus = { connected: true, lastEventAt: new Date("2026-12-11T15:31:00Z") }) =>
    renderDataStatus({ clientName: "Lakeside Vision", tz, now: NOW, today: TODAY, platforms, crm });

  it("writes times in the client's own clock", () => {
    expect(clockLabel(NOW, tz)).toBe("11 Dec, 9:40 am");
    expect(agoLabel(new Date("2026-12-11T15:12:00Z"), NOW)).toBe("28 minutes ago");
    expect(agoLabel(new Date("2026-12-09T15:40:00Z"), NOW)).toBe("2 days ago");
  });

  it("says when each pipe last brought figures in, and the last day anything was spent", () => {
    const text = status([meta()]);
    expect(text).toContain("- Figures last refreshed: 11 Dec, 9:12 am (28 minutes ago)");
    expect(text).toContain("- Last full nightly sync: 11 Dec, 6:10 am (3 hours ago)");
    expect(text).toContain("- Complete through: 10 Dec 2026 (yesterday) — up to date");
    expect(text).toContain("- Last day with any spend: yesterday, 10 Dec 2026 ($112.94 that day)");
    expect(text).toContain("- Last update received: 11 Dec, 9:31 am (9 minutes ago)");
    // Every figure in it is one an answer may quote; the clock and the dates are not figures.
    const figures = figuresInText(text, { prefix: "Data status" });
    expect(verifyFigures("Meta last spent $112.94, on 10 Dec, and refreshed 28 minutes ago.", figures).ok).toBe(true);
    expect(verifyFigures("Meta last spent $140 on 10 Dec.", figures).ok).toBe(false);
  });

  it("tells a morning's normal wait from a pipe that has fallen behind", () => {
    expect(status([meta({ through: "2026-12-09" })])).toContain("Yesterday (10 Dec 2026) is still loading");
    expect(status([meta({ through: "2026-12-05" })])).toContain("Complete through: 5 Dec 2026 only — BEHIND");
    expect(status([meta({ lastAttempt: { status: "failed", startedAt: new Date("2026-12-11T12:10:00Z") } })])).toContain(
      "The latest sync attempt FAILED",
    );
  });

  it("answers 'when did we last run ads?' with the last day of spend", () => {
    const text = status([meta({ lastSpend: { dateKey: "2026-11-02", spend: 45 } }), meta({ label: "Google", lastSpend: null, syncedAt: null })]);
    expect(text).toContain("- Last day with any spend: 2 Nov 2026 ($45.00 that day) — nothing spent since");
    expect(text).toContain("Google:\n- Figures last refreshed: never");
    expect(text).toContain("- Last day with any spend: none on record");
  });

  it("calls today's spend today's, so far — and yesterday's yesterday's", () => {
    expect(status([meta({ lastSpend: { dateKey: "2026-12-11", spend: 5.59 } })])).toContain(
      "- Last day with any spend: today, 11 Dec 2026 ($5.59 so far — today is still filling in)",
    );
    expect(status([meta()])).toContain("- Last day with any spend: yesterday, 10 Dec 2026 ($112.94 that day)");
    // The day before yesterday is not "nothing since" while yesterday may still be loading.
    expect(status([meta({ lastSpend: { dateKey: "2026-12-09", spend: 20 } })])).not.toContain("nothing spent since");
  });

  it("🔴 still says BEHIND when no full sync has worked for a long time", () => {
    const text = status([meta({ through: null, reconciledAt: new Date("2026-08-01T12:00:00Z") })]);
    expect(text).toContain("Complete through: unknown — BEHIND");
    // Nothing held at all is "never", not "behind".
    expect(status([meta({ through: null, firstKey: null, syncedAt: null, reconciledAt: null })])).not.toContain("BEHIND");
  });

  it("says when there is no CRM to have sent anything", () => {
    expect(status([meta()], { connected: false, lastEventAt: null })).toContain("No CRM is connected");
  });
});
