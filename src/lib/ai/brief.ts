import type { DashboardData } from "@/lib/metrics/dashboard";
import { crmCounts, type Insight } from "@/lib/metrics/insights";
import type { CanonicalStage } from "@/lib/stages";
import { PLATFORM_LABEL, type AdPlatform } from "@/lib/platforms";
import { dayLabel } from "@/lib/dates";
import { formatResultCount } from "@/lib/metrics/results";
import {
  div,
  formatCurrency,
  formatNumber,
  formatPercent,
  formatMultiple,
  formatChange,
  funnelCoherence,
  DASH,
} from "@/lib/metrics/compute";

/**
 * The facts a generated summary is allowed to be built from.
 *
 * Pure — no I/O, no model call. This is the half of the AI summary that decides
 * whether the output can be trusted, and it deserves to be readable and testable
 * without a network.
 *
 * ---
 *
 * TWO JOBS, AND THE SECOND IS THE POINT
 *
 * **1 · Give the model the period's facts**, already formatted the way the
 * dashboard formats them, so prose and page cannot disagree about whether cost
 * per lead was $43.71 or $43.7.
 *
 * **2 · Enumerate every number that may legitimately appear in the prose.** A
 * weekly summary is the artefact most likely to be forwarded to a client
 * unread — and a language model writing about advertising performance will
 * cheerfully produce a plausible figure that appears nowhere in the data. There
 * is no prompt that reliably prevents this. `verifyFigures` checks the finished
 * text against this list, so a fabricated number is caught by arithmetic rather
 * than by hoping someone notices.
 *
 * `allowed` is therefore not decoration. Anything omitted from it becomes a
 * number the model cannot use without being flagged, so it is built generously
 * from everything the brief states — and nothing else.
 *
 * ---
 *
 * `caveats` is the other half of honesty: what the model must NOT claim. The
 * dashboard already knows when revenue is unattributable, when spend exists with
 * no attributed leads, and which leads are being counted. Without those in the
 * brief, "the campaigns generated no revenue" is exactly the sentence a model
 * writes about a client whose deal values were simply never entered.
 */

export type FigureKind = "money" | "count" | "percent" | "multiple";

export interface AllowedFigure {
  value: number;
  kind: FigureKind;
  /** What it is, for the flag message when something close-but-wrong appears. */
  label: string;
  /**
   * The currency a money figure is in, where the lookup knows it — so Ask's
   * calculator never adds a USD spend to a CAD one.
   */
  currency?: string;
}

export interface BriefFact {
  label: string;
  display: string;
  /** Period-over-period change, already rendered ("+12.4%"). */
  change: string | null;
}

export interface ReportBrief {
  clientName: string;
  periodLabel: string;
  platformLabel: string;
  currency: string;
  facts: BriefFact[];
  funnel: string[];
  campaigns: string[];
  /** Already-written sentences from the deterministic engines. */
  anomalies: string[];
  insights: string[];
  /** What the data cannot support. The model is told not to go past these. */
  caveats: string[];
  allowed: AllowedFigure[];
}

/** Collects figures without repeating the same value twice. */
class FigureSet {
  private seen = new Set<string>();
  readonly list: AllowedFigure[] = [];

  add(value: number | null | undefined, kind: FigureKind, label: string): void {
    if (value == null || !Number.isFinite(value)) return;
    const key = `${kind}:${value}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.list.push({ value, kind, label });
  }

  /** A ratio, admitted both as itself and as its percentage. */
  addRatio(value: number | null | undefined, label: string): void {
    if (value == null || !Number.isFinite(value)) return;
    this.add(value * 100, "percent", label);
    this.add(Math.abs(value * 100), "percent", `${label} (magnitude)`);
  }
}

const STAGE_LABEL: Record<string, string> = {
  new_lead: "New leads",
  contacted: "Contacted",
  appointment_booked: "Appointments booked",
  showed: "Showed up",
  no_show: "No-shows",
  closed_won: "Closed won",
  lost: "Lost",
  disqualified: "Disqualified (never a real prospect)",
};

/**
 * The platform as the model is told it, and so as the client will read it.
 *
 * "Facebook / Meta" rather than `PLATFORM_LABEL`'s bare "Meta", because the
 * reader thinks of the product as Facebook and the prose should name it the
 * way they do.
 *
 * 🔴 A record over every platform, not `=== "google" ? … : "Facebook / Meta"`.
 * That ternary sent TikTok down the else-branch, so a TikTok client's summary
 * was briefed as "Advertising platform: Facebook / Meta" over TikTok's own
 * figures — and the model, told it was writing about Facebook, says so to the
 * client. With no fallback, a fourth platform is a compile error here rather
 * than another platform's name.
 */
const BRIEF_PLATFORM_LABEL: Record<AdPlatform, string> = {
  meta: "Facebook / Meta",
  google: "Google Ads",
  tiktok: "TikTok Ads",
};

/**
 * Nothing in the CRM is counted: none is connected, or one is but no pipeline
 * stage is mapped yet. Its counts are then unknown, not zero.
 */
function noCrm(data: DashboardData): boolean {
  return !crmCounts(data);
}

/** Why the CRM counts nothing, in the words the brief uses. */
function whyNoCrm(data: DashboardData): string {
  return data.client.crmConnected === false
    ? "no CRM is connected"
    : "the CRM is connected but no pipeline stage is mapped yet";
}

/**
 * Something in the CRM is mapped to this stage, or people were recorded in it
 * while something was. Absent means everything is. Leads are counted even
 * without a New lead stage: ad leads whose card skips it arrive there.
 */
export function tracked(data: DashboardData, stage: CanonicalStage): boolean {
  return (
    stage === "new_lead" ||
    !data.mappedStages ||
    data.mappedStages.includes(stage) ||
    (data.current.funnel[stage] ?? 0) > 0
  );
}

/**
 * What the platform itself counted, said as its own figure and never as the
 * CRM's — "15 leads, as Facebook / Meta counts them" beside "16 leads".
 *
 * The same number as the dashboard's Results tile. Meta also counts every kind
 * of lead together, which the tile's one type does not; it is given when it
 * says something more, and reaches back further than results were collected.
 */
function platformCounts(data: DashboardData): string | null {
  const r = data.results;
  if (r?.type && r.count > 0) return `${formatResultCount(r.count, r.type)} ${r.type.label.toLowerCase()}`;
  const leads = data.platform === "meta" ? data.current.ads.fbLeads : 0;
  return leads > 0 ? `${formatNumber(leads)} leads` : null;
}

export function buildBrief(
  data: DashboardData,
  insights: Insight[],
): ReportBrief {
  const c = data.current;
  const crm = !noCrm(data);
  const platform = BRIEF_PLATFORM_LABEL[data.platform];
  const currency = data.client.currency;
  const money = (v: number | null) => formatCurrency(v, currency);
  const figures = new FigureSet();

  const facts: BriefFact[] = [];
  const fact = (
    label: string,
    display: string,
    value: number | null,
    kind: FigureKind,
    deltaKey?: string,
  ) => {
    const change = deltaKey ? data.deltas[deltaKey] : null;
    figures.add(value, kind, label);
    if (change != null) figures.addRatio(change, `${label} change`);
    facts.push({
      label,
      display,
      change: change == null ? null : formatChange(change),
    });
  };

  fact("Ad spend", money(c.ads.spend), c.ads.spend, "money", "spend");
  fact("Impressions", formatNumber(c.ads.impressions), c.ads.impressions, "count");
  fact("Link clicks", formatNumber(c.ads.linkClicks), c.ads.linkClicks, "count", "linkClicks");

  const r = data.results;
  if (r?.type) {
    fact(
      `${r.type.label}, as ${platform} counts them`,
      formatResultCount(r.count, r.type),
      r.count,
      "count",
      "results",
    );
    fact(`Cost per result, as ${platform} counts them`, money(r.costPer), r.costPer, "money", "cpResult");
  }
  // Meta's count of every kind of lead, where the results above don't already say it.
  if (
    data.platform === "meta" &&
    (c.ads.fbLeads > 0 || !r?.type) &&
    !(r?.type?.family === "lead" && r.count === c.ads.fbLeads && !r.notCollected)
  ) {
    fact(`Leads of every kind, as ${platform} counts them`, formatNumber(c.ads.fbLeads), c.ads.fbLeads, "count", "fbLeads");
    if (c.ads.fbLeads > 0) {
      const each = div(c.ads.spend, c.ads.fbLeads);
      fact(`Cost per lead, as ${platform} counts them`, money(each), each, "money");
    }
  }

  const showsTracked = tracked(data, "showed");
  // Later stages outnumber leads, so what divides by leads would mislead: the
  // dashboard blanks it and says why, and so does the brief.
  const leadsShort = !funnelCoherence(c.funnel).leadsRecorded;
  const unshown = `${DASH} (not shown: more appointments than leads were recorded)`;
  // A few more than the period's new leads is ordinary — but no booking rate.
  const overbooked = `${DASH} (more appointments than this period's new leads: some booked from earlier leads, or more than once)`;

  if (!crm) {
    facts.push({
      label: "Leads, appointments, shows, deals and revenue from the CRM",
      display: `${DASH} (${whyNoCrm(data)}, so these are not known)`,
      change: null,
    });
  } else {
    fact("Leads", formatNumber(c.funnel.new_lead), c.funnel.new_lead, "count", "new_lead");
    fact(
      "Cost per lead",
      c.derived.cpLead == null && leadsShort ? unshown : money(c.derived.cpLead),
      c.derived.cpLead,
      "money",
      "cpLead",
    );

    /*
     * Both cost-per-lead figures, never only the flattering one. The qualified
     * number divides by leads that were real prospects, and quoting it alone is
     * precisely the quiet massaging this product replaces.
     */
    if (c.derived.cpLeadQualified != null) {
      fact(
        "Cost per qualified lead (excluding disqualified)",
        money(c.derived.cpLeadQualified),
        c.derived.cpLeadQualified,
        "money",
      );
    }

    if (tracked(data, "appointment_booked")) {
      fact(
        "Appointments",
        formatNumber(c.funnel.appointment_booked),
        c.funnel.appointment_booked,
        "count",
        "appointment_booked",
      );
      fact("Cost per appointment", money(c.derived.cpAppt), c.derived.cpAppt, "money", "cpAppt");
    } else {
      facts.push({ label: "Appointments", display: `${DASH} (not tracked: no CRM stage is mapped to Appointment booked)`, change: null });
    }
    if (showsTracked) {
      fact("Shows", formatNumber(c.funnel.showed), c.funnel.showed, "count", "showed");
    } else {
      facts.push({ label: "Shows", display: `${DASH} (not tracked: no CRM stage is mapped to Showed)`, change: null });
    }
    if (tracked(data, "no_show")) {
      fact("No-shows", formatNumber(c.funnel.no_show), c.funnel.no_show, "count", "no_show");
    }
    if (tracked(data, "closed_won")) {
      fact("Closed deals", formatNumber(c.funnel.closed_won), c.funnel.closed_won, "count", "closed_won");
    } else {
      facts.push({ label: "Closed deals", display: `${DASH} (not tracked: no CRM stage is mapped to Closed won)`, change: null });
    }
  }

  /*
   * 🔴 Revenue has THREE states and the brief must not flatten them.
   *
   * Caught on live data, in this file's own output: a client with no closed
   * deal was described as "Revenue: $0.00, ROAS 0.0×" directly above a caveat
   * saying revenue was unknown. The brief contradicted itself, which is worse
   * than either statement alone — the model gets to pick.
   *
   *   · no deal closed              → revenue really is zero for the period
   *   · deals closed, no values set → revenue is UNKNOWN, and $0 is a lie
   *   · some values set             → revenue is a floor, not a total
   *
   * Only the first is a number, so only the first is offered as one. In the
   * unknown case nothing is added to `allowed`, so a model writing "$0 in
   * revenue" is flagged rather than merely discouraged by a caveat.
   */
  const rev = c.revenue;
  const revenueUnknown = Boolean(rev && rev.wonOpps > 0 && rev.wonWithValue === 0);
  if (!crm) {
    // Said once above, with everything else the CRM would count.
  } else if (!tracked(data, "closed_won")) {
    facts.push({ label: "Revenue", display: `${DASH} (not tracked: no CRM stage is mapped to Closed won)`, change: null });
    facts.push({ label: "Return on ad spend", display: `${DASH} (not tracked)`, change: null });
  } else if (data.client.revenueTracked === false) {
    // A fourth state: counted by tags, which carry no deal value. Not a number.
    facts.push({ label: "Revenue", display: `${DASH} (not tracked: leads are counted by tags)`, change: null });
    facts.push({ label: "Return on ad spend", display: `${DASH} (not tracked)`, change: null });
  } else if (rev) {
    if (revenueUnknown) {
      facts.push({ label: "Revenue", display: `${DASH} (deal values not recorded)`, change: null });
      facts.push({ label: "Return on ad spend", display: `${DASH} (needs deal values)`, change: null });
    } else {
      fact("Revenue", money(rev.revenue), rev.revenue, "money", "revenue");
      figures.add(rev.wonWithValue, "count", "deals carrying a value");
      fact("Return on ad spend", formatMultiple(c.derived.roas), c.derived.roas, "multiple", "roas");
    }
  }

  const rate = (label: string, v: number | null, unknown?: string) => {
    if (!unknown) figures.addRatio(v, label);
    facts.push({ label, display: unknown ?? (v == null ? DASH : formatPercent(v, 1)), change: null });
  };
  const notTracked = `${DASH} (not tracked)`;
  if (crm) {
    if (!tracked(data, "appointment_booked")) {
      rate("Booking rate (appointments ÷ leads)", null, notTracked);
    } else rate(
      "Booking rate (appointments ÷ leads)",
      c.derived.bookPct,
      c.derived.bookPct != null
        ? undefined
        : leadsShort
          ? unshown
          : c.funnel.appointment_booked > c.funnel.new_lead
            ? overbooked
            : undefined,
    );
    // Shows no stage records are unknown, not nobody — never "0.0%".
    rate("Show rate (shows ÷ appointments)", c.derived.showPct, showsTracked ? undefined : `${DASH} (shows not tracked)`);
    if (tracked(data, "no_show") && tracked(data, "appointment_booked")) {
      const noShows = c.funnel.no_show;
      const booked = c.funnel.appointment_booked;
      rate("No-show rate (no-shows ÷ appointments)", noShows > booked ? null : div(noShows, booked));
    }
    rate(
      "Close rate (wins ÷ shows)",
      c.derived.closePct,
      !showsTracked ? `${DASH} (shows not tracked)` : !tracked(data, "closed_won") ? notTracked : undefined,
    );
  }
  rate("Click-through rate", c.derived.ctr);

  /* Funnel, as sentences rather than a table the model has to interpret. */
  const funnel = !crm
    ? []
    : data.funnel.map((step, i) => {
        const name = STAGE_LABEL[step.stage] ?? step.stage;
        if (!tracked(data, step.stage)) return `${name}: not tracked (no CRM stage is mapped to it)`;
        figures.add(step.count, "count", name);
        /*
         * An empty stage with people past it is skipped or was passed before
         * the period: a lead booked straight from a calendar never enters
         * Contacted, and "0% of new leads were contacted" is then a claim
         * about the team nobody made. A stage with more people than the one
         * before has no rate either.
         */
        if (step.count === 0 && data.funnel.slice(i + 1).some((s) => s.count > 0)) {
          return `${name}: 0 — nobody entered it in this period, though people reached later stages, so it is not a drop-off`;
        }
        if (step.skippedPast) {
          return `${name}: ${step.count} — some people went straight past this stage to a later one, so the fall from the stage before is not a drop-off`;
        }
        const prev = i > 0 ? data.funnel[i - 1].count : null;
        if (step.conversionFromPrevious == null || (prev !== null && step.count > prev)) return `${name}: ${step.count}`;
        figures.addRatio(step.conversionFromPrevious, `${step.stage} conversion`);
        figures.add(step.droppedFromPrevious, "count", `${step.stage} drop-off`);
        return `${name}: ${step.count} — ${formatPercent(step.conversionFromPrevious, 0)} of the previous stage`;
      });

  /* Campaigns, biggest spender first — the model should lead with what matters. */
  const campaigns = [...data.campaigns]
    .sort((a, b) => b.spend - a.spend)
    .slice(0, 8)
    .map((cam) => {
      figures.add(cam.spend, "money", `${cam.campaignName} spend`);
      if (!crm) return `${cam.campaignName}: ${money(cam.spend)} spend`;
      figures.add(cam.leads, "count", `${cam.campaignName} leads`);
      figures.add(cam.cpLead, "money", `${cam.campaignName} cost per lead`);
      return `${cam.campaignName}: ${money(cam.spend)} spend, ${cam.leads} leads, ${money(cam.cpLead)} per lead`;
    });
  figures.add(data.campaigns.length, "count", "number of campaigns");

  /* Anomalies arrive already written, and carry their own figures. */
  const anomalies = data.anomalies.findings.map((a) => {
    figures.add(a.value, a.metric === "spend" || a.metric === "cpLead" ? "money" : "count", a.label);
    figures.add(a.baseline, a.metric === "spend" || a.metric === "cpLead" ? "money" : "count", `${a.label} baseline`);
    if (a.baseline > 0) figures.add(a.value / a.baseline, "multiple", `${a.label} multiple`);
    figures.add(a.days, "count", "days in the unusual run");
    return a.text;
  });

  /*
   * The lead caveat states the CRM's own total beside the leads counted, so
   * both are facts the model may repeat. The total was never in `allowed`: a
   * correct "of the 702 leads in your CRM" was flagged as invented, and the
   * flag costs a second paid generation.
   */
  if (crm) {
    figures.add(data.leadFilter.paid, "count", "leads counted");
    figures.add(data.leadFilter.total, "count", "total leads in the CRM");
  }

  return {
    clientName: data.client.name,
    periodLabel: data.range.label,
    platformLabel: BRIEF_PLATFORM_LABEL[data.platform],
    currency,
    facts,
    funnel,
    campaigns,
    anomalies,
    insights: insights.map((i) => i.text),
    caveats: buildCaveats(data),
    allowed: figures.list,
  };
}

/**
 * Figures Ask adds to the brief that the written summary does not carry: the
 * cost of a click and of a thousand impressions, and the average day's spend
 * — what a teammate asks for and a client's summary never needs. Worked out
 * here, by the dashboard's own definitions, so the model never has to.
 */
export function addAskFacts(brief: ReportBrief, data: DashboardData, days: number): void {
  const c = data.current;
  const money = (v: number | null) => formatCurrency(v, data.client.currency);
  const figures = new FigureSet();
  const add = (label: string, value: number | null, deltaKey?: string) => {
    if (value == null || !Number.isFinite(value)) return;
    const change = deltaKey ? data.deltas[deltaKey] : null;
    figures.add(value, "money", label);
    if (change != null) figures.addRatio(change, `${label} change`);
    brief.facts.push({ label, display: money(value), change: change == null ? null : formatChange(change) });
  };
  const clicks = data.platform === "meta" ? "link click" : "click";
  if (c.ads.linkClicks > 0) add(`Cost per ${clicks}`, c.derived.cpc, "cpc");
  if (c.ads.impressions > 0) add("Cost per 1,000 impressions (CPM)", c.derived.cpm, "cpm");
  if (days > 1) add(`Average spend per day, over the ${days} days`, div(c.ads.spend, days));
  brief.allowed.push(...figures.list);
}

/**
 * What the numbers cannot support — stated so the model does not fill the gap.
 *
 * Every entry here corresponds to a real, already-detected condition. None is a
 * generic disclaimer: a caveat that always fires trains the reader (and the
 * model) to skip the whole block.
 */
function buildCaveats(data: DashboardData): string[] {
  const out: string[] = [];
  const c = data.current;
  const meta = data.platform === "meta";
  const crm = !noCrm(data);
  const name = PLATFORM_LABEL[data.platform];
  const counted = platformCounts(data);

  if (!crm) {
    /*
     * One statement for everything a CRM would count. TikTok counted 224
     * leads for a client with no CRM, and Ask reported zero leads and broken
     * tracking (10 Dec 2026).
     */
    out.push(
      data.client.crmConnected === false
        ? `No CRM (GoHighLevel) is connected for this client, so its leads, appointments, shows, deals and revenue are UNKNOWN, not zero. Never say the advertising brought no leads, no appointments or no revenue, and never say tracking is broken: nothing is connected to record them.${
            counted ? ` The only count of results is ${name}'s own, above.` : ""
          }`
        : `GoHighLevel is connected for this client, but none of its pipeline stages is mapped, so the CRM counts nothing yet: its leads, appointments, shows, deals and revenue are UNKNOWN, not zero. Never say the advertising brought no leads, no appointments or no revenue; say the stages need mapping on the client's Connections page.${
            counted ? ` The only count of results is ${name}'s own, above.` : ""
          }`,
    );
  } else if (data.attributionGap) {
    out.push(
      `Spend was recorded but NOT ONE lead from these ads reached the CRM in this period${
        counted ? `, although ${name} itself counted ${counted}` : ""
      }. Do not describe the advertising as having produced no leads. Either the leads are in the CRM without a campaign id or lead tag saying they came from an ad, or they never reached it — phone calls from an ad, for example. Say it is not known which.`,
    );
  }

  /*
   * The three revenue states, said correctly. See the matching block in
   * `buildBrief` — a caveat that disagrees with the figures above it is not a
   * safeguard, it is a second story the model can choose between.
   */
  const rev = c.revenue;
  if (!crm || !tracked(data, "closed_won")) {
    // Covered by the statements above and below.
  } else if (data.client.revenueTracked === false) {
    out.push(
      "Revenue and return on ad spend are NOT TRACKED for this client: its leads are counted from GoHighLevel tags, which carry no deal value. Do not state, imply or estimate any revenue or return on ad spend, and do not describe it as zero.",
    );
  } else if (!rev || rev.wonOpps === 0) {
    out.push(
      "No deal reached closed-won in this period, so its revenue is genuinely zero — but deals from these leads can still close later, and a period's revenue keeps growing after the period ends. Do not present zero revenue as a final verdict on the advertising.",
    );
  } else if (rev.wonWithValue === 0) {
    out.push(
      "Deals closed in this period but NOT ONE carries a monetary value in the CRM, so revenue and return on ad spend are UNKNOWN, not zero. Do not state, imply or estimate a revenue figure.",
    );
  } else if (rev.wonWithValue < rev.wonOpps) {
    out.push(
      `Only ${rev.wonWithValue} of ${rev.wonOpps} closed deals carry a value, so the revenue figure is a floor rather than a total. Say so if you quote it.`,
    );
  }

  if (crm && !tracked(data, "showed")) {
    out.push(
      `Attendance is NOT TRACKED for this client: no CRM stage is mapped to Showed. Shows, show rate and close rate are UNKNOWN, not zero — never say nobody showed up or give a 0% show rate.${
        tracked(data, "no_show") ? " The no-shows above are recorded and can be quoted." : ""
      }`,
    );
  }
  const unmapped = (
    [
      ["appointment_booked", "appointments and the booking rate"],
      ["closed_won", "closed deals, revenue and return on ad spend"],
    ] as const
  ).filter(([stage]) => crm && !tracked(data, stage));
  if (unmapped.length > 0) {
    out.push(
      `NOT TRACKED for this client, because no CRM stage is mapped to them: ${unmapped.map(([, what]) => what).join("; and ")}. They are UNKNOWN, not zero — never say nobody booked or bought, and never give them as 0.`,
    );
  }

  if (data.results?.type && data.results.notCollected) {
    out.push(
      `${name}'s results were only recorded for part of this period, so the results count above covers part of it and is low.${
        meta ? " Its count of every kind of lead covers the whole period." : ""
      } Say so if you quote it.`,
    );
  }

  if (data.incompleteFrom) {
    const day = dayLabel(data.incompleteFrom);
    out.push(
      `The figures from ${day} on are not complete yet: ${name}'s data for ${data.incompleteFrom === data.range.endKey ? "that day" : "those days"} has not been fully loaded since ${data.incompleteFrom === data.range.endKey ? "it" : "they"} ended, so the period's totals are a little low. Say so if you quote them, and never call ${day} a drop or compare it with complete days.`,
    );
  }

  /*
   * 🔴 The next two sentences are about Meta's data, and only a Meta brief
   * carries them.
   *
   * Ad-id coverage counts deals whose contact has a `meta_ad_id`, and the
   * restatement window is `fb_daily_metrics.is_provisional` — both Meta columns.
   * On every other platform the loaders hand back zeroes for them today
   * (`loadCreatives`, `getProvisionalCoverage`), which is all that kept a
   * TikTok summary from being told its leads lack a Meta ad id. Gated here, a
   * loader that one day fills either field for another platform cannot put
   * Meta's tracking into that platform's prose: a constraint about the wrong
   * pipe, which the model would repeat to the client as a fact about theirs.
   */
  const cov = data.revenueCoverage;
  if (meta && cov && cov.totalDeals > 0 && cov.attributedDeals === 0) {
    out.push(
      "No lead carries a Meta ad id, so revenue cannot be traced to any individual creative. Do not attribute a deal, or the absence of one, to a specific ad or video.",
    );
  }

  if (meta && data.provisional.provisionalRows > 0 && data.provisional.since) {
    out.push(
      `Meta may still restate figures from ${data.provisional.since} onward as attribution windows fill, so the most recent days can move. Do not present them as final.`,
    );
  }

  /*
   * Which leads the figures count, said by the rule that counted them.
   *
   * 🔴 Meta's are whatever the client's paid-lead filter selects, so its mode
   * decides. Google's and TikTok's are matched by their own click or campaign
   * id and ignore that filter entirely (`platformLeadPredicate`; the dashboard
   * says the same through `leadFilterDescription`). Keyed on Meta's mode for
   * every platform, a TikTok brief on "all" said nothing while counting only
   * TikTok's leads, and on any other mode (the default "either" included)
   * called the rest "not attributed to advertising" when they may well be
   * Meta's.
   */
  const f = data.leadFilter;
  if (!crm) {
    // No CRM, no leads to say which of.
  } else if (meta) {
    if (f.mode !== "all") {
      out.push(
        `These figures count ${f.paid} paid leads out of ${f.total} total leads in the CRM — the rest are not attributed to advertising and are excluded. Do not describe the paid figure as the client's total lead volume.`,
      );
    }
  } else if (f.paid < f.total) {
    out.push(
      `These figures count the ${f.paid} leads carrying a ${name} click or campaign id, out of ${f.total} total leads in the CRM — the rest came in some other way, other advertising included, and are excluded. Do not describe the ${name} figure as the client's total lead volume.`,
    );
  }

  if (data.anomalies.judgedDays === 0) {
    out.push(
      "There is not yet enough history to say whether any day was unusual. Do not describe the period as steady, consistent or stable on that basis.",
    );
  }

  if (data.creativesError) {
    out.push(
      "Creative-level data could not be read for this period. Do not comment on individual images or videos.",
    );
  }

  return out;
}

/**
 * The brief as the plain text the model actually receives.
 *
 * Kept next to the builder so the shape the model sees and the shape the
 * validator is built from can never drift apart — they come from one object.
 */
export function renderBrief(b: ReportBrief): string {
  const lines: string[] = [
    `Client: ${b.clientName}`,
    `Advertising platform: ${b.platformLabel}`,
    `Reporting period: ${b.periodLabel}`,
    `Currency: ${b.currency}`,
    "",
    "HEADLINE FIGURES (value, then change vs the previous period of equal length). Leads, appointments, shows, no-shows and deals are counted in the client's CRM; figures \"as … counts them\" are the ad platform's own count. The two are never added together or swapped for each other:",
    ...b.facts.map(
      (f) => `  - ${f.label}: ${f.display}${f.change ? ` (${f.change} vs previous period)` : ""}`,
    ),
  ];

  if (b.funnel.length) {
    lines.push("", "FUNNEL — people entering each stage during the period:", ...b.funnel.map((s) => `  - ${s}`));
  }
  if (b.campaigns.length) {
    lines.push("", "CAMPAIGNS, highest spend first:", ...b.campaigns.map((s) => `  - ${s}`));
  }
  if (b.insights.length) {
    lines.push("", "PERIOD-OVER-PERIOD HEADLINES already derived from the data:", ...b.insights.map((s) => `  - ${s}`));
  }
  if (b.anomalies.length) {
    lines.push(
      "",
      "UNUSUAL INDIVIDUAL DAYS, measured against this account's own trailing 28 days:",
      ...b.anomalies.map((s) => `  - ${s}`),
    );
  }
  if (b.caveats.length) {
    lines.push(
      "",
      "WHAT THIS DATA CANNOT SUPPORT — treat each as a hard constraint on what you write:",
      ...b.caveats.map((s) => `  - ${s}`),
    );
  }

  return lines.join("\n");
}
