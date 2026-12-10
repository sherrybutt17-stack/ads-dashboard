import { describe, it, expect } from "vitest";
import { buildBrief, renderBrief } from "./brief";
import { verifyFigures } from "./verify";
import { EMPTY_FUNNEL, EMPTY_ADS, buildFunnelSteps, derive } from "@/lib/metrics/compute";
import { EMPTY_RESULTS_SUMMARY } from "@/lib/metrics/results";
import type { DashboardData } from "@/lib/metrics/dashboard";
import type { RevenueTotals } from "@/lib/metrics/compute";
import { AD_PLATFORMS } from "@/lib/platforms";
import { FUNNEL_PATH } from "@/lib/stages";

/**
 * What the model is told, and — more importantly — what it is told it may not
 * say.
 *
 * The brief is the only input to a generated summary, so a fact missing from it
 * is a fact the model has to invent or omit, and a caveat missing from it is a
 * claim nothing prevents.
 */

function makeData(over: Partial<DashboardData> = {}): DashboardData {
  const funnel = { ...EMPTY_FUNNEL, new_lead: 46, appointment_booked: 12, closed_won: 2 };
  const ads = { ...EMPTY_ADS, spend: 2847.32, impressions: 96_191, linkClicks: 742 };
  const revenue: RevenueTotals = { wonOpps: 2, wonWithValue: 2, revenue: 9600 };
  const current = {
    label: "Selected range",
    funnel,
    ads,
    derived: derive(funnel, ads, revenue),
    revenue,
  };
  return {
    platform: "meta",
    client: {
      id: "c1",
      name: "Parfaire",
      slug: "parfaire",
      timezone: "America/Los_Angeles",
      currency: "USD",
      lastSyncedAt: null,
      firstWebhookAt: null,
    },
    range: { startKey: "2026-07-15", endKey: "2026-08-13", label: "Jul 15 – Aug 13" },
    current,
    previous: current,
    deltas: { spend: 0.489, new_lead: 0.077, cpLead: 0.383 },
    funnel: [],
    daily: [],
    campaigns: [],
    pipelineDistribution: { stages: [], total: 0 },
    leads: [],
    speedToLead: {} as DashboardData["speedToLead"],
    heatmap: {} as DashboardData["heatmap"],
    prevDaily: [],
    annotations: [],
    anomalies: { findings: [], judgedDays: 30, testedDays: 30 },
    provisional: { totalRows: 0, provisionalRows: 0, since: null },
    creatives: [],
    creativeLeads: {} as DashboardData["creativeLeads"],
    adLevelSynced: true,
    creativesError: null,
    revenueCoverage: {
      totalDeals: 2,
      attributedDeals: 2,
      recentContactsWithAdId: 5,
      recentContacts: 10,
    },
    breakdowns: {} as DashboardData["breakdowns"],
    attributionGap: false,
    leadFilter: { mode: "all", tag: "", total: 46, attributed: 46, tagged: 0, paid: 46 },
    ...over,
  } as DashboardData;
}

const caveats = (d: DashboardData) => buildBrief(d, []).caveats.join(" ");

/* ------------------------------------------------------------------ *
 * The allow-list
 * ------------------------------------------------------------------ */

describe("the allowed figures", () => {
  it("admits every headline number the brief states", () => {
    const brief = buildBrief(makeData(), []);
    const text = brief.facts.map((f) => f.display).join(" ");
    // Round-trip: everything printed in the brief must survive its own check,
    // or the model is being handed figures it will be flagged for repeating.
    expect(verifyFigures(text, brief.allowed).ok).toBe(true);
  });

  it("admits a delta both as a ratio and as a percentage", () => {
    const brief = buildBrief(makeData(), []);
    expect(verifyFigures("Spend rose 48.9%.", brief.allowed).ok).toBe(true);
    // And the sign-flipped magnitude, because prose says "down 62.8%" for −0.628.
    const withFall = makeData({ deltas: { cpAppt: -0.628 } });
    const b2 = buildBrief(withFall, []);
    expect(verifyFigures("Cost per appointment fell 62.8%.", b2.allowed).ok).toBe(true);
  });

  it("does not admit a number that is merely nearby", () => {
    const brief = buildBrief(makeData(), []);
    expect(verifyFigures("We saw 47 leads.", brief.allowed).ok).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * Revenue has three states
 * ------------------------------------------------------------------ */

describe("revenue", () => {
  const withRevenue = (r: RevenueTotals | null) => {
    const d = makeData();
    const funnel = { ...d.current.funnel };
    const ads = { ...d.current.ads };
    return makeData({
      current: {
        ...d.current,
        revenue: r,
        derived: derive(funnel, ads, r),
      } as DashboardData["current"],
    });
  };

  it("🔴 says UNKNOWN, not zero, when deals closed with no values recorded", () => {
    /*
     * The state that produces the confident false sentence: "the campaigns
     * generated no revenue" about a client who simply never types deal values
     * into GoHighLevel.
     */
    const d = withRevenue({ wonOpps: 3, wonWithValue: 0, revenue: 0 });
    const brief = buildBrief(d, []);
    const revenueFact = brief.facts.find((f) => f.label === "Revenue")!;

    expect(revenueFact.display).toContain("–");
    expect(revenueFact.display).not.toContain("$0.00");
    expect(caveats(d)).toMatch(/UNKNOWN, not zero/);

    // 🔴 And the enforcement, not merely the instruction: "$0" is not an
    // allowed money figure, so writing it is flagged.
    expect(verifyFigures("Revenue was $0 this period.", brief.allowed).ok).toBe(false);
  });

  it("🔴 does not contradict itself between the figures and the caveats", () => {
    /*
     * Found in this file's own live output: the brief printed "Revenue: $0.00,
     * ROAS 0.0×" directly above a caveat saying revenue was unknown. Two stories
     * in one document is worse than either, because the model picks.
     */
    const d = withRevenue({ wonOpps: 3, wonWithValue: 0, revenue: 0 });
    const rendered = renderBrief(buildBrief(d, []));
    expect(rendered).not.toMatch(/Revenue: \$0\.00/);
    expect(rendered).not.toMatch(/Return on ad spend: 0\.0×/);
  });

  it("says zero — and that it can still grow — when nothing closed at all", () => {
    // A different fact from "we do not know", and a genuinely true one.
    const d = withRevenue({ wonOpps: 0, wonWithValue: 0, revenue: 0 });
    expect(caveats(d)).toMatch(/genuinely zero/);
    expect(caveats(d)).toMatch(/can still close later/);
    expect(buildBrief(d, []).facts.find((f) => f.label === "Revenue")!.display).toBe("$0.00");
  });

  it("calls a partially valued figure a floor", () => {
    const d = withRevenue({ wonOpps: 5, wonWithValue: 2, revenue: 9600 });
    expect(caveats(d)).toMatch(/floor rather than a total/);
  });

  it("states the figure plainly when every deal carries a value", () => {
    const d = withRevenue({ wonOpps: 2, wonWithValue: 2, revenue: 9600 });
    expect(caveats(d)).not.toMatch(/floor|UNKNOWN|genuinely zero/);
  });
});

/* ------------------------------------------------------------------ *
 * The other constraints
 * ------------------------------------------------------------------ */

describe("caveats name what the data cannot support", () => {
  it("🔴 distinguishes missing attribution from absent leads", () => {
    // "The advertising produced no leads" is a claim about the ads. The truth
    // may be a claim about the tracking, and they lead opposite ways.
    const d = makeData({ attributionGap: true });
    expect(caveats(d)).toMatch(/attribution is missing|NOT ONE lead/);
    expect(caveats(makeData())).not.toMatch(/NOT ONE lead/);
  });

  it("names the paid-lead filter so the count is not read as total volume", () => {
    const d = makeData({
      leadFilter: { mode: "attributed", tag: "", total: 702, attributed: 14, tagged: 0, paid: 14 },
    });
    expect(caveats(d)).toContain("14 paid leads out of 702");
  });

  it("lets the summary repeat the CRM total its caveat states", () => {
    // Left out of `allowed`, a correct sentence was flagged as invented — and
    // a flag costs a second paid generation.
    for (const platform of AD_PLATFORMS) {
      const brief = buildBrief(
        makeData({
          platform,
          leadFilter: { mode: "attributed", tag: "", total: 702, attributed: 14, tagged: 0, paid: 14 },
        }),
        [],
      );
      expect(verifyFigures("Of the 702 leads in the CRM, 14 came from ads.", brief.allowed).ok).toBe(true);
    }
  });

  it("🔴 keeps Meta's caveat on any filter but 'all', even when every lead matches it", () => {
    const meta = (mode: "all" | "attributed", paid: number, total: number) =>
      caveats(makeData({ leadFilter: { mode, tag: "", total, attributed: paid, tagged: 0, paid } }));
    // Meta counts what the filter selects, so the filter is what must be said —
    // whether or not it happened to exclude anything this period.
    expect(meta("attributed", 46, 46)).toContain("46 paid leads out of 46");
    expect(meta("all", 46, 46)).not.toMatch(/paid leads out of/);
  });

  it("warns that recent Meta figures can still move", () => {
    const d = makeData({
      provisional: { totalRows: 30, provisionalRows: 12, since: "2026-08-01" },
    });
    expect(caveats(d)).toContain("2026-08-01");
  });

  it("forbids commenting on creatives when creative data failed to load", () => {
    const d = makeData({ creativesError: "column does not exist" });
    expect(caveats(d)).toMatch(/Do not comment on individual images or videos/);
  });

  it("forbids attributing a deal to an ad when no lead carries an ad id", () => {
    const d = makeData({
      revenueCoverage: {
        totalDeals: 4,
        attributedDeals: 0,
        recentContactsWithAdId: 0,
        recentContacts: 20,
      },
    });
    expect(caveats(d)).toMatch(/specific ad or video/);
  });

  it("does not pad — a healthy account gets few constraints", () => {
    // A caveat block that always fires is one the model learns to skim, exactly
    // like a disclaimer footer that appears on every page.
    expect(buildBrief(makeData(), []).caveats.length).toBeLessThanOrEqual(1);
  });
});

describe("the rendered brief", () => {
  it("carries the constraints section wherever there are constraints", () => {
    const d = makeData({ attributionGap: true });
    expect(renderBrief(buildBrief(d, []))).toContain("WHAT THIS DATA CANNOT SUPPORT");
  });

  it("names the client, the period, the platform and the currency", () => {
    const out = renderBrief(buildBrief(makeData(), []));
    expect(out).toContain("Parfaire");
    expect(out).toContain("Jul 15 – Aug 13");
    expect(out).toContain("Facebook / Meta");
    expect(out).toContain("USD");
  });
});

/* ------------------------------------------------------------------ *
 * The platform
 * ------------------------------------------------------------------ */

describe("🔴 every platform is briefed as itself", () => {
  it("calls a TikTok brief TikTok, and nowhere Facebook or Meta", () => {
    /*
     * The label was `google ? "Google Ads" : "Facebook / Meta"`, so a TikTok
     * client's summary was briefed as Facebook over TikTok's own figures — and
     * the model writes about whichever platform the brief names.
     */
    const out = renderBrief(buildBrief(makeData({ platform: "tiktok" }), []));
    expect(out).toContain("Advertising platform: TikTok Ads");
    expect(out).not.toMatch(/Facebook|Meta/);
  });

  it("gives each platform its own name", () => {
    // A platform added to the list fails here until it is named.
    const labels = Object.fromEntries(
      AD_PLATFORMS.map((p) => [p, buildBrief(makeData({ platform: p }), []).platformLabel]),
    );
    expect(labels).toEqual({
      meta: "Facebook / Meta",
      google: "Google Ads",
      tiktok: "TikTok Ads",
    });
  });

  it("never puts Meta's tracking into a TikTok brief, even handed it", () => {
    // Both Meta-only inputs filled, as if a loader had let them through for
    // another platform: ad-id coverage with no attributed deal, and days
    // still inside Meta's restatement window.
    const leaked = {
      revenueCoverage: {
        totalDeals: 4,
        attributedDeals: 0,
        recentContactsWithAdId: 0,
        recentContacts: 20,
      },
      provisional: { totalRows: 30, provisionalRows: 12, since: "2026-08-01" },
    };

    // On Meta they produce both sentences, so their absence below is the
    // gate at work rather than a fixture that never triggers them.
    const onMeta = caveats(makeData({ ...leaked, platform: "meta" }));
    expect(onMeta).toMatch(/No lead carries a Meta ad id/);
    expect(onMeta).toMatch(/Meta may still restate/);

    const onTiktok = renderBrief(buildBrief(makeData({ ...leaked, platform: "tiktok" }), []));
    expect(onTiktok).not.toMatch(/Meta|Facebook/);
  });

  it("says which leads a TikTok brief counts, by TikTok's rule and not Meta's filter", () => {
    /*
     * TikTok's leads are the ones carrying a ttclid or TikTok campaign id; the
     * client's Meta paid-lead filter plays no part. So a client on "all" must
     * not leave 14 of 702 reading as the client's whole lead volume.
     */
    const counted = (mode: "all" | "attributed", paid: number, total: number) =>
      caveats(
        makeData({
          platform: "tiktok",
          leadFilter: { mode, tag: "", total, attributed: paid, tagged: 0, paid },
        }),
      );

    expect(counted("all", 14, 702)).toContain(
      "the 14 leads carrying a TikTok click or campaign id, out of 702",
    );
    // Whatever Meta's mode — and the rest are not called unadvertised, since
    // they may be Meta's.
    expect(counted("attributed", 14, 702)).toContain("carrying a TikTok click");
    expect(counted("attributed", 14, 702)).not.toMatch(/not attributed to advertising/);
    // Every lead in the CRM is TikTok's: nothing to qualify.
    expect(counted("all", 46, 46)).not.toMatch(/total leads in the CRM/);
  });
});

describe("what the CRM and the platform each count", () => {
  const results = (over: Partial<DashboardData["results"]> = {}) =>
    ({ ...EMPTY_RESULTS_SUMMARY, type: { key: "lead", label: "Leads", family: "lead", decimals: 0 }, ...over }) as DashboardData["results"];

  it("🔴 gives the platform's own count beside the CRM's, never instead of it", () => {
    const b = buildBrief(makeData({ results: results({ count: 15, costPer: 110.33 }) }), []);
    const text = renderBrief(b);
    expect(text).toContain("Leads, as Facebook / Meta counts them: 15");
    expect(text).toContain("Cost per result, as Facebook / Meta counts them: $110.33");
    expect(text).toContain("  - Leads: 46");
    expect(b.allowed.some((f) => f.value === 15 && f.kind === "count")).toBe(true);
  });

  it("gives Meta's count of every lead type where the results say less", () => {
    const data = makeData({ results: results({ count: 12, type: { key: "offsite_conversion.fb_pixel_lead", label: "Website leads", family: "lead", decimals: 0 } as never }) });
    data.current = { ...data.current, ads: { ...data.current.ads, fbLeads: 15 } };
    const text = renderBrief(buildBrief(data, []));
    expect(text).toContain("Website leads, as Facebook / Meta counts them: 12");
    expect(text).toContain("Leads of every kind, as Facebook / Meta counts them: 15");
    // Once, when both say the same thing.
    const same = makeData({ results: results({ count: 15 }) });
    same.current = { ...same.current, ads: { ...same.current.ads, fbLeads: 15 } };
    expect(renderBrief(buildBrief(same, []))).not.toContain("Leads of every kind");
  });

  it("keeps Google's fractional conversions", () => {
    const data = makeData({
      platform: "google",
      results: results({ type: { key: "google:conversions", label: "Conversions", family: "conversion", decimals: 2 } as never, count: 3.5, costPer: 59 }),
    });
    expect(renderBrief(buildBrief(data, []))).toContain("Conversions, as Google Ads counts them: 3.5");
  });

  it("🔴 without a CRM, says its counts are unknown — never zero, never broken tracking", () => {
    /*
     * TikTok counted 224 leads for a client with no GoHighLevel; Ask said 0
     * leads and blamed the attribution (10 Dec 2026).
     */
    const data = makeData({
      platform: "tiktok",
      attributionGap: true,
      results: results({ count: 224, costPer: 19.73 }),
      client: { ...makeData().client, crmConnected: false },
    });
    data.current = { ...data.current, funnel: { ...EMPTY_FUNNEL } };
    const b = buildBrief(data, []);
    const text = renderBrief(b);
    expect(text).toContain("Leads, as TikTok Ads counts them: 224");
    expect(text).not.toMatch(/  - Leads: /);
    expect(text).not.toMatch(/Booking rate|Show rate|Close rate|Revenue: |FUNNEL/);
    expect(text).not.toMatch(/per lead,? 0 leads|, 0 leads/);
    const said = b.caveats.join(" ");
    expect(said).toContain("No CRM (GoHighLevel) is connected");
    expect(said).toContain("TikTok's own");
    expect(said).not.toMatch(/attribution is missing|NOT ONE lead|closed-won|paid leads out of/);
    // "0 leads" from the CRM is not a figure anyone may quote.
    expect(b.allowed.some((f) => f.label === "total leads in the CRM")).toBe(false);
  });

  it("🔴 when the CRM holds none of the ads' leads, quotes the platform's count", () => {
    const data = makeData({ attributionGap: true, results: results({ count: 3 }) });
    const said = buildBrief(data, []).caveats.join(" ");
    expect(said).toContain("NOT ONE lead from these ads reached the CRM");
    expect(said).toContain("although Meta itself counted 3 leads");
  });
});

describe("stages nothing records", () => {
  /** A calendar funnel: no stage mapped to Showed, 7 no-shows recorded. */
  const calendar = () => {
    const data = makeData({ mappedStages: ["new_lead", "contacted", "appointment_booked", "no_show", "closed_won", "lost"] });
    data.current = {
      ...data.current,
      funnel: { ...data.current.funnel, new_lead: 18, contacted: 0, appointment_booked: 16, showed: 0, no_show: 7, closed_won: 0 },
    };
    data.current.derived = derive(data.current.funnel, data.current.ads, data.current.revenue);
    data.funnel = buildFunnelSteps(data.current.funnel, FUNNEL_PATH);
    return data;
  };

  it("🔴 says shows aren't tracked, never a 0% show rate, and gives the no-shows", () => {
    const b = buildBrief(calendar(), []);
    const text = renderBrief(b);
    expect(text).toContain("Shows: – (not tracked: no CRM stage is mapped to Showed)");
    expect(text).toContain("Show rate (shows ÷ appointments): – (shows not tracked)");
    expect(text).toContain("No-shows: 7");
    expect(text).toContain("No-show rate (no-shows ÷ appointments): 43.8%");
    expect(text).toContain("Showed up: not tracked");
    expect(text).not.toContain("0.0%");
    expect(b.caveats.join(" ")).toMatch(/Attendance is NOT TRACKED .* never say nobody showed up/);
    expect(b.allowed.some((f) => f.kind === "percent" && f.value === 0)).toBe(false);
  });

  it("🔴 doesn't call a skipped stage a drop-off", () => {
    // Booked straight from the calendar, so nobody entered Contacted.
    const text = renderBrief(buildBrief(calendar(), []));
    expect(text).toContain("Contacted: 0 — nobody entered it in this period, though people reached later stages");
    expect(text).not.toContain("0% of the previous stage");

    // Five marked contacted, the rest booked straight from the calendar.
    const some = calendar();
    some.current = { ...some.current, funnel: { ...some.current.funnel, contacted: 5 } };
    some.funnel = buildFunnelSteps(some.current.funnel, FUNNEL_PATH);
    const t2 = renderBrief(buildBrief(some, []));
    expect(t2).toContain("Contacted: 5 — some people went straight past this stage");
    expect(t2).not.toMatch(/Contacted: 5 — \d+% of the previous stage/);
  });

  it("keeps a genuine 0% show rate where shows are recorded", () => {
    const data = calendar();
    data.mappedStages = [...data.mappedStages!, "showed"];
    expect(renderBrief(buildBrief(data, []))).toContain("Show rate (shows ÷ appointments): 0.0%");
  });

  it("says why cost per lead is blank", () => {
    const data = makeData();
    data.current = { ...data.current, funnel: { ...data.current.funnel, new_lead: 11, appointment_booked: 16 } };
    data.current.derived = derive(data.current.funnel, data.current.ads, data.current.revenue);
    const text = renderBrief(buildBrief(data, []));
    expect(text).toContain("Cost per lead: – (not shown: more appointments than leads were recorded)");
    expect(text).toContain("Booking rate (appointments ÷ leads): – (not shown: more appointments than leads were recorded)");
  });
});

describe("a last day still loading", () => {
  it("🔴 is labelled incomplete, never a drop", () => {
    const b = buildBrief(makeData({ incompleteFrom: "2026-11-30", range: { startKey: "2026-11-01", endKey: "2026-11-30", label: "Nov 1 – Nov 30" } }), []);
    expect(b.caveats.join(" ")).toMatch(/figures from Nov 30 on are not complete yet.*never call Nov 30 a drop/);
  });
});

describe("a CRM that counts nothing yet", () => {
  it("🔴 connected with no stage mapped: unknown, never zero", () => {
    /*
     * A Google client whose GoHighLevel is installed but unmapped: the brief
     * printed "Appointments: 0" and "Revenue: $0.00" (10 Dec 2026).
     */
    const data = makeData({
      platform: "google",
      mappedStages: [],
      attributionGap: true,
      results: { ...EMPTY_RESULTS_SUMMARY, type: { key: "google:conversions", label: "Conversions", family: "conversion", decimals: 2 } as never, count: 3, costPer: 68.83 },
    });
    data.current = { ...data.current, funnel: { ...EMPTY_FUNNEL } };
    const b = buildBrief(data, []);
    const text = renderBrief(b);
    expect(text).toContain("the CRM is connected but no pipeline stage is mapped yet, so these are not known");
    expect(text).not.toMatch(/Appointments: 0|Revenue: \$0|Closed deals: 0|  - Leads: 0/);
    expect(b.caveats.join(" ")).toMatch(/none of its pipeline stages is mapped.*Google's own/);
    expect(b.caveats.join(" ")).not.toMatch(/NOT ONE lead|genuinely zero/);
  });

  it("names appointments and deals nothing records", () => {
    const data = makeData({ mappedStages: ["new_lead", "contacted"] });
    data.current = { ...data.current, funnel: { ...data.current.funnel, appointment_booked: 0, closed_won: 0 } };
    const b = buildBrief(data, []);
    const text = renderBrief(b);
    expect(text).toContain("Appointments: – (not tracked: no CRM stage is mapped to Appointment booked)");
    expect(text).toContain("Closed deals: – (not tracked: no CRM stage is mapped to Closed won)");
    expect(text).toContain("Revenue: – (not tracked: no CRM stage is mapped to Closed won)");
    expect(text).toContain("Booking rate (appointments ÷ leads): – (not tracked)");
    expect(b.caveats.join(" ")).toMatch(/NOT TRACKED .*appointments and the booking rate; and closed deals, revenue/);
  });
});

describe("results collected for part of a period", () => {
  it("🔴 says the count is low, and gives Meta's count of every lead beside it", () => {
    const data = makeData({
      results: { ...EMPTY_RESULTS_SUMMARY, type: { key: "lead", label: "Website leads", family: "lead", decimals: 0 } as never, count: 9, notCollected: true },
    });
    data.current = { ...data.current, ads: { ...data.current.ads, fbLeads: 9 } };
    const b = buildBrief(data, []);
    const text = renderBrief(b);
    expect(text).toContain("Website leads, as Facebook / Meta counts them: 9");
    expect(text).toContain("Leads of every kind, as Facebook / Meta counts them: 9");
    expect(b.caveats.join(" ")).toMatch(/results were only recorded for part of this period/);
  });
});
