import type { CanonicalStage } from "@/lib/stages";

/**
 * Pure metric computation. No I/O, no database, no dates — everything here is
 * a total function of its inputs so it can be unit-tested exhaustively.
 *
 * The governing rule: EVERY ratio returns `null` when its denominator is zero
 * or missing, and the UI renders `null` as "-". Never 0, never NaN, never
 * Infinity. A zero cost-per-lead reads as "free leads"; a dash reads as "no
 * data", which is the truth. The old spreadsheet showed 0.00% show rates
 * alongside three closed deals — exactly this failure.
 */

export interface FunnelCounts {
  new_lead: number;
  contacted: number;
  appointment_booked: number;
  showed: number;
  no_show: number;
  closed_won: number;
  lost: number;
  /** Never a real prospect — wrong number, spam, out of area. Not `lost`. */
  disqualified: number;
  /**
   * Leads that entered in this window and have NEVER been disqualified.
   *
   * NOT `new_lead - disqualified`. The two counts describe different
   * populations: a June lead marked junk in August would subtract from August's
   * leads without ever having been in them, and on a quiet month can drive the
   * figure negative. This is its own query — "entered new_lead in the window,
   * with no disqualification transition ever" — so it is always a subset of
   * `new_lead` by construction.
   */
  new_lead_qualified: number;
}

export const EMPTY_FUNNEL: FunnelCounts = {
  new_lead: 0,
  contacted: 0,
  appointment_booked: 0,
  showed: 0,
  no_show: 0,
  closed_won: 0,
  lost: 0,
  disqualified: 0,
  new_lead_qualified: 0,
};

export interface AdTotals {
  spend: number;
  impressions: number;
  clicksAll: number;
  linkClicks: number;
  /** Meta-reported leads, for reconciliation against the CRM funnel. */
  fbLeads: number;
  /**
   * Deduplicated people. `null` unless separately queried for this exact
   * period — it can never be summed from daily rows.
   */
  reach: number | null;
}

export const EMPTY_ADS: AdTotals = {
  spend: 0,
  impressions: 0,
  clicksAll: 0,
  linkClicks: 0,
  fbLeads: 0,
  reach: null,
};

/**
 * Closed-won value for a period.
 *
 * `wonWithValue` is carried alongside the sum rather than derived from it,
 * because "we closed 6 deals and none of them has a value recorded" and "we
 * closed 6 deals worth $0" are different facts and must not collapse into the
 * same $0. Verified live: 43 of 64 closed-won opportunities carry a value, and
 * none created since March does — so this distinction is load-bearing today,
 * not hypothetical.
 */
export interface RevenueTotals {
  /** Distinct opportunities that ENTERED closed_won during the window. */
  wonOpps: number;
  /** Of those, how many carry a deal value above zero. */
  wonWithValue: number;
  /** Sum of monetary_value across those opportunities. */
  revenue: number;
}

export const EMPTY_REVENUE: RevenueTotals = {
  wonOpps: 0,
  wonWithValue: 0,
  revenue: 0,
};

export interface DerivedMetrics {
  cpLead: number | null;
  /** Spend ÷ leads that were real prospects. Null when nothing was disqualified. */
  cpLeadQualified: number | null;
  cpAppt: number | null;
  cpShow: number | null;
  cpWon: number | null;
  bookPct: number | null;
  showPct: number | null;
  closePct: number | null;
  optinPct: number | null;
  ctr: number | null;
  cpm: number | null;
  cpc: number | null;
  /** Revenue ÷ spend. Null when unknowable — see `roasFrom`. */
  roas: number | null;
  /** Average recorded deal size, over deals that actually carry a value. */
  avgDeal: number | null;
}

/** Guarded division. The single most important function in this file. */
export function div(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return null;
  if (denominator === 0) return null;
  const r = numerator / denominator;
  return Number.isFinite(r) ? r : null;
}

/**
 * Cost per acquisition, with one deliberate departure from raw arithmetic.
 *
 * When spend is 0 but conversions occurred, `div` would return exactly 0 and
 * the UI would print "$0.00 per lead" — which reads as "we acquired these for
 * free". That is the precise failure in the source spreadsheet's May–Jun 2026
 * rows: 25 leads recorded against $0.00 spend, displayed as $0.00 CP-LEAD, and
 * nobody questioned it for two months.
 *
 * You cannot acquire conversions from paid ads with zero spend. That
 * combination means one of two things — the spend feed is broken, or these
 * conversions were not paid-acquired — and both are "unknown", not "free". So
 * we return null and let the health check surface the anomaly.
 *
 * Note the genuinely empty case (0 spend, 0 conversions) already returns null
 * via the zero denominator, and a real zero-conversion period with spend
 * returns null too. Only the anomaly is special-cased.
 */
export function costPer(spend: number, conversions: number): number | null {
  if (conversions > 0 && spend === 0) return null;
  return div(spend, conversions);
}

/**
 * Return on ad spend, with the same refusal-to-guess as `costPer`.
 *
 * Deals closed but no value recorded against any of them → `null`, not `0`.
 * A "0.0x ROAS" reads as "these ads made no money", when the truth is that
 * nobody filled the value field. Reporting the first as though it were the
 * second is precisely the class of silent wrongness this dashboard replaced —
 * and it would blame the ads for an operations gap.
 *
 * A period where NOTHING closed is different, and deliberately returns a real
 * `0` rather than a dash: we know the return was zero. Dashes are reserved for
 * absent knowledge — if a real zero also rendered as a dash, the dash would stop
 * carrying information. Zero spend still returns null via `div`, since revenue
 * against no spend is unattributable rather than an infinite return.
 */
export function roasFrom(
  rev: RevenueTotals | null,
  spend: number,
): number | null {
  // null = never queried for this period. Distinct from "queried, found none",
  // and it must not fall through to div(0, spend) === 0 — that would print a
  // confident 0.0× for a period whose revenue nobody ever looked up.
  if (rev === null) return null;
  if (rev.wonOpps > 0 && rev.wonWithValue === 0) return null;
  return div(rev.revenue, spend);
}

/**
 * A stage-to-stage conversion rate, or null where the funnel says it cannot be
 * one.
 *
 * The stages are nested — every appointment is a lead that booked, every show
 * is an appointment that was attended — so a numerator larger than its
 * denominator is not a very good rate. It is the pipeline reporting that the
 * earlier stage is missing people the later one has, and the only honest output
 * for a ratio whose denominator is the wrong population is no ratio at all.
 */
function stageRate(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null;
  if (numerator > denominator) return null;
  return div(numerator, denominator);
}

/**
 * Which halves of the funnel are recording enough to divide by.
 *
 * Split in two because the two failures are independent and have different
 * fixes. A book whose ads drive to a calendar loses the TOP (`new_lead`) and
 * keeps every appointment; a book with an unmapped attendance stage loses the
 * MIDDLE (`showed`) and keeps its wins. Nulling all four rates whenever either
 * happens would hide three working numbers to report one broken one.
 *
 * Each test is "does a later stage outnumber an earlier one", read off the
 * same counts the table renders: the funnel contradicting itself. Leads get a
 * little room first (`LEAD_SLACK`), because a small excess is no contradiction.
 *
 * Exported because the UI has to explain the blank. A dash the reader cannot
 * account for is its own kind of broken — worse than a wrong number, because
 * there is nothing to act on — so `MetricsTable` asks this and prints the
 * contradiction underneath the table in words.
 */
export interface FunnelCoherence {
  /** `new_lead` is not short: no later stage outnumbers it. */
  leadsRecorded: boolean;
  /** `showed` is not short: nothing downstream of it outnumbers it. */
  showsRecorded: boolean;
}

/**
 * How far appointments may outrun leads before the lead count is disbelieved.
 *
 * Some excess is ordinary: a lead from last month books this month, or one
 * person books twice — one lead, two appointments. Blanking cost per lead for
 * that hid a correct number from exactly the clients whose ads fill a calendar.
 * What the guard exists for is a missing top, where leads enter below New lead
 * unrecognised and appointments run to a multiple of them: 3 against 25. A
 * fifth over, and never fewer than 2, is as far as timing plausibly stretches
 * one period. The booking rate itself still blanks above 100% (`stageRate`).
 */
export const LEAD_SLACK = { share: 0.2, atLeast: 2 } as const;

function leadsBelieved(f: FunnelCounts): boolean {
  if (f.new_lead === 0) return f.appointment_booked === 0;
  return f.appointment_booked <= f.new_lead + Math.max(LEAD_SLACK.atLeast, f.new_lead * LEAD_SLACK.share);
}

/** The line under an Appointments figure: the booking rate, or why there isn't one. */
export function bookingNote(funnel: FunnelCounts, bookPct: number | null): string {
  if (!funnelCoherence(funnel).leadsRecorded) return "more appts than leads recorded";
  if (funnel.appointment_booked > funnel.new_lead) return "more than this period's new leads";
  return `${formatPercent(bookPct, 1)} of leads`;
}

export function funnelCoherence(funnel: FunnelCounts): FunnelCoherence {
  return {
    leadsRecorded: leadsBelieved(funnel),
    /*
     * Against wins only, deliberately. A no-show is a SIBLING of a show, not a
     * later stage, so `no_show > showed` is an ordinary bad month and must not
     * blank the rate. A win is strictly downstream: nobody closes a deal with
     * someone who never turned up.
     */
    showsRecorded: funnel.closed_won <= funnel.showed,
  };
}

export function derive(
  funnel: FunnelCounts,
  ads: AdTotals,
  revenue: RevenueTotals | null = null,
): DerivedMetrics {
  const { spend, impressions, linkClicks } = ads;
  const { leadsRecorded, showsRecorded } = funnelCoherence(funnel);
  return {
    // Cost per stage — denominators come from the CRM ledger, which is the
    // source of truth for what actually happened downstream of the click.
    //
    // Cost per lead shares bookPct's denominator, so it shares its guard. When
    // appointments outnumber new leads, leads are entering the pipeline below
    // its top (a calendar funnel) and spend ÷ new leads overstates the cost
    // several times over. Blank, with the reason on the tile, beats a confident
    // wrong number.
    cpLead: leadsRecorded ? costPer(spend, funnel.new_lead) : null,
    /**
     * Cost per lead that was actually a prospect.
     *
     * Always rendered NEXT TO `cpLead`, never instead of it. Quietly dropping
     * junk from the denominator is precisely the massaging this product exists
     * to replace — and showing both also neutralises the incentive split, since
     * the client has reason to over-mark junk to argue the ads are bad and the
     * agency has reason to under-mark it. With both on screen neither works.
     *
     * Null when nothing has been disqualified, so the second number appears only
     * where it says something the first does not.
     */
    cpLeadQualified:
      leadsRecorded && funnel.disqualified > 0
        ? costPer(spend, funnel.new_lead_qualified)
        : null,
    cpAppt: costPer(spend, funnel.appointment_booked),
    cpShow: costPer(spend, funnel.showed),
    cpWon: costPer(spend, funnel.closed_won),

    /*
     * Stage-to-stage conversion — suppressed when the funnel's own counts say
     * the rate cannot mean what it reads.
     *
     * 🔴 These three shipped as bare divisions, and the live gg-ads book
     * rendered this on the Reports tab:
     *
     *     Window   Leads  Appts  Shown  No Show  Won  |  Book %   Show %  Close %
     *     30 Days      3     25      0        7    2  |  833.33%   0.00%        —
     *     90 Days     30     40      0       18    4  |  133.33%   0.00%        —
     *
     * Every one of those percentages is arithmetically correct and none of
     * them is true.
     *
     * A booking rate of 833% is not a spectacular month. Stages are NESTED —
     * an appointment is a lead that booked — so appointments can never exceed
     * leads, and when they do it means leads are entering the pipeline below
     * its top. This client's ads drive to a calendar, so a paid lead lands in
     * GoHighLevel already sitting in "Appointment Booked" and never passes
     * through a stage mapped to `new_lead`. The denominator is simply not the
     * population the numerator came from. `checkFunnelShape` in `health.ts`
     * already raises this as amber; the table went on printing the number.
     *
     * A show rate of 0.00% against four closed deals is the same lie in the
     * other direction. Nobody wins a deal with someone who never showed up, so
     * `showed = 0, closed_won = 4` cannot be a business result — it is a stage
     * that is not being recorded. On this book `showed` has exactly one GHL
     * stage bound to it and not one transition has ever landed there, while
     * 2,251 transitions sit in stages mapped to nothing at all. "Nobody showed
     * up" and "a show can never be counted" are opposite findings, and 0.00%
     * reports the first while the truth is the second.
     *
     * `MetricsTable` opens by stating the rule this restores: undefined values
     * render as an em-dash, never as 0.00, because "the distinction between
     * 'zero happened' and 'we cannot compute this' is the single most important
     * thing these tables communicate". A dash sends the reader to the stage
     * mapping. An 833% sends them nowhere, and a 0.00% sends them somewhere
     * worse — chasing a show rate that no amount of selling can move.
     *
     * Suppressed, not clamped. Capping 833% at 100% would state something
     * equally false with more confidence, and `funnelIsCoherent` below is what
     * the UI reads to explain the blank rather than leaving it bare.
     */
    bookPct: leadsRecorded ? stageRate(funnel.appointment_booked, funnel.new_lead) : null,
    showPct: showsRecorded ? stageRate(funnel.showed, funnel.appointment_booked) : null,
    closePct: showsRecorded ? stageRate(funnel.closed_won, funnel.showed) : null,

    // Landing-page conversion: of the people who clicked through, how many
    // became a lead. This is the metric that exposed the real problem in the
    // source spreadsheet — click-to-lead fell from ~16% to ~3%.
    // Shares `bookPct`'s denominator, so it shares its fate: a lead count the
    // funnel has already shown to be short understates this rate by the same
    // factor. `health.ts` names opt-in rate explicitly among the figures that
    // are unusable while the funnel's top is unmapped.
    optinPct: leadsRecorded ? div(funnel.new_lead, linkClicks) : null,

    // Traffic economics. Derived from summed components, never averaged from
    // per-day ratios, which would weight a $1 day equally with a $1,000 day.
    ctr: div(linkClicks, impressions),
    cpm: impressions === 0 ? null : div(spend * 1000, impressions),
    cpc: div(spend, linkClicks),

    // Value, not just cost. Until this existed the dashboard could say a lead
    // cost $34 but never whether it was worth having.
    roas: roasFrom(revenue, spend),
    avgDeal: revenue ? div(revenue.revenue, revenue.wonWithValue) : null,
  };
}

/** Sum closed-won value across periods. All three fields are additive. */
export function sumRevenue(rows: RevenueTotals[]): RevenueTotals {
  return rows.reduce<RevenueTotals>(
    (acc, r) => ({
      wonOpps: acc.wonOpps + r.wonOpps,
      wonWithValue: acc.wonWithValue + r.wonWithValue,
      revenue: acc.revenue + r.revenue,
    }),
    { ...EMPTY_REVENUE },
  );
}

/** Sum ad totals across days. Reach is deliberately excluded — see AdTotals. */
export function sumAds(rows: AdTotals[]): AdTotals {
  return rows.reduce<AdTotals>(
    (acc, r) => ({
      spend: acc.spend + r.spend,
      impressions: acc.impressions + r.impressions,
      clicksAll: acc.clicksAll + r.clicksAll,
      linkClicks: acc.linkClicks + r.linkClicks,
      fbLeads: acc.fbLeads + r.fbLeads,
      reach: null,
    }),
    { ...EMPTY_ADS },
  );
}

export function sumFunnels(rows: FunnelCounts[]): FunnelCounts {
  return rows.reduce<FunnelCounts>(
    (acc, r) => ({
      new_lead: acc.new_lead + r.new_lead,
      contacted: acc.contacted + r.contacted,
      appointment_booked: acc.appointment_booked + r.appointment_booked,
      showed: acc.showed + r.showed,
      no_show: acc.no_show + r.no_show,
      closed_won: acc.closed_won + r.closed_won,
      lost: acc.lost + r.lost,
      disqualified: acc.disqualified + r.disqualified,
      new_lead_qualified: acc.new_lead_qualified + r.new_lead_qualified,
    }),
    { ...EMPTY_FUNNEL },
  );
}

/**
 * Period-over-period change, as a signed ratio.
 *
 * `null` when the previous period is 0 — "up from nothing" is not a percentage,
 * and rendering it as +100% or ∞ would be a lie. The sheet printed "-" here and
 * that was correct.
 */
export function pctChange(
  current: number | null,
  previous: number | null,
): number | null {
  if (current === null || previous === null) return null;
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return null;
  if (previous === 0) return null;
  return (current - previous) / Math.abs(previous);
}

/**
 * Which direction is good for this metric?
 *
 * Cost metrics improve when they fall. Rendering a 20% drop in cost-per-lead in
 * red because "down = bad" would invert the meaning of the whole dashboard.
 */
export type Polarity = "higher-better" | "lower-better" | "neutral";

export const METRIC_POLARITY: Record<string, Polarity> = {
  spend: "neutral",
  impressions: "neutral",
  reach: "neutral",
  linkClicks: "higher-better",
  new_lead: "higher-better",
  contacted: "higher-better",
  appointment_booked: "higher-better",
  showed: "higher-better",
  closed_won: "higher-better",
  no_show: "lower-better",
  lost: "lower-better",
  cpLead: "lower-better",
  cpAppt: "lower-better",
  cpShow: "lower-better",
  cpWon: "lower-better",
  cpc: "lower-better",
  cpm: "lower-better",
  bookPct: "higher-better",
  showPct: "higher-better",
  closePct: "higher-better",
  optinPct: "higher-better",
  ctr: "higher-better",
  revenue: "higher-better",
  roas: "higher-better",
  avgDeal: "higher-better",
  // Board stats (src/lib/board/catalog.ts). `catalog.test.ts` holds every
  // catalogue statKey to an entry here and in METRIC_DEFINITIONS.
  clicks: "higher-better",
  clicksAll: "higher-better",
  fbLeads: "higher-better",
  cpFbLead: "lower-better",
  fbLeadsOnsite: "higher-better",
  cpFbLeadOnsite: "lower-better",
  fbLeadsPixel: "higher-better",
  cpFbLeadPixel: "lower-better",
  ctrAll: "higher-better",
  cpcAll: "lower-better",
  landRate: "higher-better",
  holdRate: "higher-better",
  results: "higher-better",
  cpResult: "lower-better",
  googleConversions: "higher-better",
  cpConversion: "lower-better",
  frequency: "neutral",
  landingPageViews: "higher-better",
  video3sViews: "higher-better",
  hookRate: "higher-better",
  thruPlays: "higher-better",
  postReactions: "higher-better",
  postComments: "higher-better",
  postShares: "higher-better",
  postSaves: "higher-better",
  pageLikes: "higher-better",
  postEngagement: "higher-better",
  purchases: "higher-better",
  cpPurchase: "lower-better",
  new_lead_qualified: "higher-better",
  // Every other figure each platform reports.
  outboundClicks: "higher-better",
  outboundCtr: "higher-better",
  cpOutboundClick: "lower-better",
  cpLpv: "lower-better",
  pageEngagement: "higher-better",
  photoViews: "higher-better",
  postEngagementRate: "higher-better",
  cpEngagement: "lower-better",
  cpPageLike: "lower-better",
  videoPlays: "higher-better",
  videoP25: "higher-better",
  videoP50: "higher-better",
  videoP75: "higher-better",
  videoP95: "higher-better",
  videoP100: "higher-better",
  cpThruPlay: "lower-better",
  cp3sPlay: "lower-better",
  registrations: "higher-better",
  cpRegistration: "lower-better",
  contacts: "higher-better",
  cpContact: "lower-better",
  schedules: "higher-better",
  cpSchedule: "lower-better",
  applications: "higher-better",
  cpApplication: "lower-better",
  addsToCart: "higher-better",
  cpAddToCart: "lower-better",
  checkouts: "higher-better",
  cpCheckout: "lower-better",
  contentViews: "higher-better",
  cpContentView: "lower-better",
  callsPlaced: "higher-better",
  cpCall: "lower-better",
  messagingConversations: "higher-better",
  cpMessagingConversation: "lower-better",
  allConversions: "higher-better",
  cpAllConversion: "lower-better",
  conversionValue: "higher-better",
  convValuePerCost: "higher-better",
  allConversionsValue: "higher-better",
  viewThroughConversions: "higher-better",
  conversionRate: "higher-better",
  interactions: "higher-better",
  interactionRate: "higher-better",
  engagements: "higher-better",
  engagementRate: "higher-better",
  phoneCalls: "higher-better",
  videoViews: "higher-better",
  viewRate: "higher-better",
  cpv: "lower-better",
  tiktokConversions: "higher-better",
  cpTiktokConversion: "lower-better",
  tiktokCvr: "higher-better",
  tiktokLikes: "higher-better",
  tiktokComments: "higher-better",
  tiktokShares: "higher-better",
  tiktokFollows: "higher-better",
  cpTiktokFollow: "lower-better",
  tiktokProfileVisits: "higher-better",
  tiktokVideoViews: "higher-better",
  tiktokViewRate: "higher-better",
  tiktokCpv: "lower-better",
  tiktokVideo2s: "higher-better",
  tiktokVideo6s: "higher-better",
  tiktokVideoP25: "higher-better",
  tiktokVideoP50: "higher-better",
  tiktokVideoP75: "higher-better",
  tiktokVideoP100: "higher-better",
};

/**
 * How large a move must be before it is called good or bad.
 *
 * Colouring every non-zero delta means a 0.8% drift in cost-per-lead arrives
 * with the same red as a 40% blowout. At this product's volumes most small
 * moves are one extra lead or one day's budget landing on the other side of a
 * date boundary — noise wearing a verdict. Painting it green or red teaches the
 * reader that the colours carry no information, and then the 40% move gets
 * skimmed past too.
 *
 * The delta itself is still SHOWN inside the band — we are withholding the
 * judgement, not the number. Anyone who wants to read 1.2% can read it.
 *
 * 5% deliberately matches `insights.ts`'s NOTABLE threshold, so the prose strip
 * at the top of the page and the tiles below it cannot disagree about whether
 * something moved.
 */
export const SENTIMENT_DEAD_BAND = 0.05;

/**
 * `good` | `bad` | `neutral` for a change, honouring polarity — the metric's
 * own, or `given` for one the map does not know (an agency's own metric).
 */
export function changeSentiment(
  metric: string,
  change: number | null,
  given?: Polarity,
): "good" | "bad" | "neutral" {
  if (change === null || !Number.isFinite(change)) return "neutral";
  if (Math.abs(change) < SENTIMENT_DEAD_BAND) return "neutral";
  const polarity = given ?? METRIC_POLARITY[metric] ?? "neutral";
  if (polarity === "neutral") return "neutral";
  const improving = polarity === "higher-better" ? change > 0 : change < 0;
  return improving ? "good" : "bad";
}

/**
 * Drop-off between consecutive funnel stages.
 *
 * This is the view the source spreadsheet could not produce at all: it reported
 * stage totals but never where people were being lost.
 */
export interface FunnelStep {
  stage: CanonicalStage;
  count: number;
  /** Conversion from the previous stage. `null` for the first step. */
  conversionFromPrevious: number | null;
  /** People lost between the previous stage and this one. */
  droppedFromPrevious: number | null;
  /**
   * False when nothing in the CRM is mapped to the stage: its count is unknown,
   * not zero, and so is any rate into or out of it. Absent means tracked.
   */
  tracked?: false;
  /**
   * True when a later stage holds more people than this one: some went
   * straight past it, so the fall from the stage before is not a drop-off.
   * A lead booked from a calendar never enters Contacted; "16 leads, 31%
   * continue, 11 lost" was 11 bookings. Absent means nobody is known to have.
   */
  skippedPast?: true;
}

/**
 * `mapped` is the stages the CRM is mapped to (`getMappedStages`), when known:
 * an unmapped one nobody was recorded in is marked untracked rather than read
 * as nobody reaching it — "16 lost" at a Showed stage that nothing records.
 * People recorded before a stage was unmapped still count there. New lead
 * always counts: ad leads whose card skips it are counted there
 * (`leadArrivals`).
 */
export function buildFunnelSteps(
  funnel: FunnelCounts,
  path: CanonicalStage[],
  mapped?: ReadonlySet<CanonicalStage>,
): FunnelStep[] {
  const tracked = (s: CanonicalStage) =>
    !mapped || s === "new_lead" || mapped.has(s) || (funnel[s as keyof FunnelCounts] ?? 0) > 0;
  return path.map((stage, i) => {
    const count = funnel[stage as keyof FunnelCounts] ?? 0;
    const prev = i > 0 ? path[i - 1] : null;
    const known = tracked(stage);
    if (prev === null || !known || !tracked(prev)) {
      return {
        stage,
        count,
        conversionFromPrevious: null,
        droppedFromPrevious: null,
        ...(known ? {} : { tracked: false as const }),
      };
    }
    const prevCount = funnel[prev as keyof FunnelCounts] ?? 0;
    const passed = path
      .slice(i + 1)
      .some((later) => tracked(later) && (funnel[later as keyof FunnelCounts] ?? 0) > count);
    if (passed && count < prevCount) {
      return { stage, count, conversionFromPrevious: null, droppedFromPrevious: null, skippedPast: true as const };
    }
    return {
      stage,
      count,
      conversionFromPrevious: div(count, prevCount),
      droppedFromPrevious: prevCount - count,
    };
  });
}

/* ------------------------------------------------------------------ *
 * Formatting — shared by every table so the dashboard reads uniformly
 * ------------------------------------------------------------------ */

/** The sheet's convention: undefined values render as a dash, not zero. */
export const DASH = "–";

export function formatCurrency(
  v: number | null,
  currency = "USD",
  opts: { compact?: boolean } = {},
): string {
  if (v === null || !Number.isFinite(v)) return DASH;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    notation: opts.compact && Math.abs(v) >= 10_000 ? "compact" : "standard",
    minimumFractionDigits: opts.compact && Math.abs(v) >= 10_000 ? 1 : 2,
    maximumFractionDigits: 2,
  }).format(v);
}

export function formatPercent(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return DASH;
  return `${(v * 100).toFixed(digits)}%`;
}

export function formatNumber(v: number | null, opts: { compact?: boolean } = {}): string {
  if (v === null || !Number.isFinite(v)) return DASH;
  return new Intl.NumberFormat("en-US", {
    notation: opts.compact && Math.abs(v) >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: 0,
  }).format(v);
}

/** Signed percentage for change columns, e.g. "+12.4%" / "−8.1%". */
/**
 * `3.4×`. Its own format because ROAS is a ratio of money to money, not money.
 *
 * Lives here, in the pure metrics layer, and NOT in `StatTile` where it started.
 * `StatTile` is a `"use client"` module, so a server component that imported
 * this function and called it hit React's client/server boundary — "Attempted
 * to call formatMultiple() from the server" — which threw during render and
 * dropped the ENTIRE dashboard into its error boundary. A formatter is not a
 * component; it belongs with the other formatters.
 */
export function formatMultiple(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return DASH;
  return `${v.toFixed(v >= 10 ? 0 : 1)}×`;
}

export function formatChange(v: number | null, digits = 1): string {
  if (v === null || !Number.isFinite(v)) return DASH;
  const pct = v * 100;
  const sign = pct > 0 ? "+" : pct < 0 ? "−" : "";
  return `${sign}${Math.abs(pct).toFixed(digits)}%`;
}
