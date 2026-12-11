import type { BreakdownKey } from "@/db/schema";
import type { DashboardData } from "@/lib/metrics/dashboard";
import type { BreakdownSegment, SpendRecency } from "@/lib/metrics/queries";
import type { CostStage, RowResult } from "@/lib/metrics/campaign-stages";
import type { MetaAdIdentity } from "@/lib/metrics/board-queries";
import { VERDICT_LABEL } from "@/lib/metrics/keepkill";
import { crmCounts } from "@/lib/metrics/insights";
import { div, formatCurrency, formatNumber, funnelCoherence } from "@/lib/metrics/compute";
import { rangeLabel, shiftDateKey } from "@/lib/dates";
import { tracked } from "../brief";

/**
 * What Ask's lookups beyond the headline brief read: every campaign, the ads,
 * the audience splits, and how fresh the data is — as plain lines.
 *
 * Pure. Each is built from the same `DashboardData` the dashboard renders
 * (`campaignStages`, `breakdowns`, `tiktokCreatives`, `keepKill`), so a figure
 * here is the figure in the Ads, Creatives and "Where the money went" tabs.
 *
 * 🔴 No person ever: campaign, ad and segment names, counts and money only.
 * Every number written here is one the model may repeat (the tools read the
 * figures back out of this text), so nothing is printed that the dashboard
 * would not show.
 */

const STAGE_NOUN: Record<CostStage, string> = {
  new_lead: "leads",
  appointment_booked: "appointments",
  showed: "shows",
  closed_won: "closed deals",
};
const STAGES: readonly CostStage[] = ["new_lead", "appointment_booked", "showed", "closed_won"];

/** How many campaigns or ads a list names before summing up the rest. */
export const LIST_LIMIT = 25;
export const ADS_LIMIT = 15;

function day(key: string): string {
  return rangeLabel(key, key);
}

function pct(v: number | null, digits = 1): string | null {
  return v == null || !Number.isFinite(v) ? null : `${(v * 100).toFixed(digits)}%`;
}

function daysFrom(fromKey: string, toKey: string): number {
  const [fy, fm, fd] = fromKey.split("-").map(Number);
  const [ty, tm, td] = toKey.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

/**
 * How many days without spend are ordinary for this campaign or ad.
 *
 * Two: yesterday may still be loading for a US client, so a campaign whose
 * last spend was the day before yesterday is not yet "stopped". More for one
 * that spends on only some of its days — a pay-per-lead campaign is charged
 * when a lead comes in — read from its own rhythm while it ran (its first to
 * its last day of spend in the last 60): twice its usual gap between days of
 * spend, never more than two weeks.
 */
function quietAllowed(r: SpendRecency): number {
  if (!r.first || r.days < 2) return 2;
  const gap = (daysFrom(r.first, r.last) + 1) / r.days;
  // Spends on most days: a missed day here and there is not a rhythm.
  if (gap < 1.5) return 2;
  return Math.min(14, Math.ceil(gap * 2));
}

export function isRunning(r: SpendRecency | null | undefined, today: string): boolean {
  return Boolean(r && daysFrom(r.last, today) <= quietAllowed(r));
}

/** Whether something is spending now, from the last day it spent and how often it spends. */
export function runningNote(r: SpendRecency | null | undefined, today: string): string {
  if (!r) return "NOT RUNNING: no spend on record";
  if (!isRunning(r, today)) return `NOT RUNNING: last spend ${day(r.last)}, nothing since`;
  return quietAllowed(r) > 2
    ? `running, though it spends only on some days (${r.days} of the last 60) — last spend ${day(r.last)}`
    : `running (last spend ${day(r.last)})`;
}

/** "1 lead", "2 leads"; "1 website lead", "3 website leads". */
function counted(n: number, plural: string, decimals = 0): string {
  const shown = n.toLocaleString("en-US", { maximumFractionDigits: decimals });
  const one = n === 1 && /[^s]s$/i.test(plural) ? plural.slice(0, -1) : plural;
  return `${shown} ${one}`;
}

function resultText(r: RowResult | null | undefined, money: (v: number | null) => string): string | null {
  if (!r || r.count <= 0) return null;
  return `${counted(r.count, r.label.toLowerCase(), r.decimals)}${r.costPer != null ? ` at ${money(r.costPer)} each` : ""}`;
}

/** The CRM's counts for one row, each stage only where it is tracked, with its cost. */
function crmText(
  data: DashboardData,
  counts: Record<CostStage, number>,
  costs: Record<CostStage, { cost: number | null }>,
  money: (v: number | null) => string,
): string | null {
  if (!crmCounts(data)) return null;
  // Later stages outnumbering leads: what divides by leads is blanked, as on the dashboard.
  const leadCostShown = funnelCoherence(data.current.funnel).leadsRecorded;
  const parts = STAGES.filter((s) => tracked(data, s)).map((s) => {
    const n = counts[s] ?? 0;
    const cost = s === "new_lead" && !leadCostShown ? null : costs[s]?.cost;
    return `${counted(n, STAGE_NOUN[s])}${n > 0 && cost != null ? ` (${money(cost)} each)` : ""}`;
  });
  return parts.length ? `CRM: ${parts.join(", ")}` : null;
}

/** Spend, delivery, clicks — and the rates worked out here so the model never has to. */
function deliveryText(
  spend: number,
  impressions: number | null,
  clicks: number | null,
  money: (v: number | null) => string,
  clickNoun: string,
): string {
  const parts = [`${money(spend)} spend`];
  if (impressions != null) parts.push(`${formatNumber(impressions)} ${impressions === 1 ? "impression" : "impressions"}`);
  if (clicks != null) {
    parts.push(clicks === 1 ? `1 ${clickNoun.replace(/s$/, "")}` : `${formatNumber(clicks)} ${clickNoun}`);
    const ctr = impressions ? pct(div(clicks, impressions), 2) : null;
    if (ctr) parts.push(`CTR ${ctr}`);
    const cpc = div(spend, clicks);
    if (cpc != null && clicks > 0) parts.push(`${money(cpc)} per click`);
  }
  return parts.join(", ");
}

/* ------------------------------------------------------------------ *
 * Campaigns
 * ------------------------------------------------------------------ */

export function renderCampaigns(opts: {
  data: DashboardData;
  /** Each campaign's Results in its main type, as Ads Manager shows them. */
  results: ReadonlyMap<string, RowResult>;
  /** Campaign id → when it last spent, and how often it spends. */
  lastSpend: ReadonlyMap<string, SpendRecency> | null;
  today: string;
}): string {
  const { data, results, lastSpend, today } = opts;
  const money = (v: number | null) => formatCurrency(v, data.client.currency);
  const clickNoun = data.platform === "meta" ? "link clicks" : "clicks";
  const verdicts = new Map(data.keepKill.assessments.map((a) => [a.id, a]));
  const rows = [...data.campaignStages.rows].sort(
    (a, b) => b.spend - a.spend || (b.counts.new_lead ?? 0) - (a.counts.new_lead ?? 0),
  );
  if (rows.length === 0) return "No campaign spent anything or brought a lead in this period.";

  const lines = [
    `${rows.length} campaign${rows.length === 1 ? "" : "s"} in this period, highest spend first.${
      lastSpend ? " Each says whether it is running now, from the last day it spent." : ""
    }`,
  ];
  if (data.keepKill.judged > 0) {
    lines.push(`"Keep or stop" is the dashboard's own verdict (the Recommendations tab). ${data.keepKill.stageReason}`);
  } else if (data.keepKill.stageReason) {
    lines.push(`No "Keep or stop" verdicts this period: ${data.keepKill.stageReason}`);
  }
  for (const r of rows.slice(0, LIST_LIMIT)) {
    if (!r.campaignId) {
      // The CRM's leads that carry no campaign: not a campaign, never "running".
      const crm = crmText(data, r.counts, r.costs, money);
      if (crm) lines.push(`- ${r.campaignName} (leads that carry no campaign of this platform, so no spend): ${crm.replace(/ \([^)]*each\)/g, "")}`);
      continue;
    }
    const parts = [deliveryText(r.spend, r.impressions, r.linkClicks, money, clickNoun)];
    const res = resultText(results.get(r.campaignId), money);
    if (res) parts.push(`Results: ${res}`);
    const crm = crmText(data, r.counts, r.costs, money);
    if (crm) parts.push(crm);
    const running = lastSpend ? isRunning(lastSpend.get(r.campaignId), today) : true;
    const v = verdicts.get(r.campaignId);
    if (v) {
      parts.push(
        `Keep or stop: ${VERDICT_LABEL[v.verdict]} — ${v.reason}${
          running ? "" : " (this describes the period; the campaign is not running now, so do not suggest scaling it)"
        }`,
      );
    }
    const status = lastSpend ? ` [${runningNote(lastSpend.get(r.campaignId), today)}]` : "";
    lines.push(`- ${r.campaignName}${status}: ${parts.join(" · ")}`);
  }
  const rest = rows.slice(LIST_LIMIT);
  if (rest.length > 0) {
    const restSpend = rest.reduce((s, r) => s + r.spend, 0);
    lines.push(`… and ${rest.length} more campaigns with ${money(restSpend)} spend between them, not listed.`);
  }
  return lines.join("\n");
}

/* ------------------------------------------------------------------ *
 * Ads
 * ------------------------------------------------------------------ */

export const AD_SORTS = ["spend", "results", "cost_per_result", "ctr", "crm_leads", "cost_per_lead"] as const;
export type AdSort = (typeof AD_SORTS)[number];

interface AdLine {
  id: string;
  name: string;
  where: string;
  spend: number;
  impressions: number | null;
  clicks: number | null;
  result: RowResult | null;
  counts: Record<CostStage, number> | null;
  costs: Record<CostStage, { cost: number | null }> | null;
  extra: string[];
}

const SORT_NOTE: Record<AdSort, string> = {
  spend: "highest spend first",
  results: "most results first (the platform's own count)",
  cost_per_result: "lowest cost per result first — only ads with at least one result",
  ctr: "highest click-through rate first — only ads with at least 1,000 impressions",
  crm_leads: "most CRM leads first",
  cost_per_lead: "lowest cost per CRM lead first — only ads with at least one CRM lead",
};

function sortAds(ads: AdLine[], by: AdSort): AdLine[] {
  const key = (a: AdLine): number | null => {
    switch (by) {
      case "spend":
        return a.spend;
      case "results":
        return a.result?.count ?? 0;
      case "cost_per_result":
        return a.result && a.result.count > 0 && a.result.costPer != null ? -a.result.costPer : null;
      case "ctr":
        return a.impressions != null && a.impressions >= 1000 && a.clicks != null ? a.clicks / a.impressions : null;
      case "crm_leads":
        return a.counts?.new_lead ?? 0;
      case "cost_per_lead": {
        const cost = a.costs?.new_lead?.cost;
        return a.counts && a.counts.new_lead > 0 && cost != null ? -cost : null;
      }
    }
  };
  return ads
    .map((a) => ({ a, k: key(a) }))
    .filter((x): x is { a: AdLine; k: number } => x.k !== null)
    .sort((x, y) => y.k - x.k || y.a.spend - x.a.spend)
    .map((x) => x.a);
}

const OFF_STATUSES = new Set(["PAUSED", "ARCHIVED", "DELETED", "DISABLE", "AD_STATUS_DISABLE"]);

export function renderAds(opts: {
  data: DashboardData;
  sortBy: AdSort;
  /** Meta: ad id → its text and switch. */
  identity: ReadonlyMap<string, MetaAdIdentity> | null;
  /** Ad id (Meta) or asset key (TikTok) → when it last spent, and how often. */
  lastSpend: ReadonlyMap<string, SpendRecency> | null;
  today: string;
  /** The first day of ad-level history. Meta's defaults to its ad-set split's. */
  adLevelSince?: string | null;
}): string {
  const { data, sortBy, identity, lastSpend, today } = opts;
  const since = opts.adLevelSince ?? (data.platform === "meta" ? (data.campaignStages.adsetSplit?.since ?? null) : null);
  const money = (v: number | null) => formatCurrency(v, data.client.currency);
  const lines: string[] = [];
  let ads: AdLine[] = [];

  if (data.platform === "meta") {
    if (!data.adLevelSynced) return "Ad-level figures have never been synced for this client, so no ad can be named. Say so.";
    const split = data.campaignStages.adsetSplit;
    if (!split) return "Ad-level figures could not be loaded just now. Say the ad breakdown is unavailable.";
    for (const c of data.campaignStages.rows) {
      for (const set of c.adsets ?? []) {
        for (const ad of set.ads) {
          if (!ad.adId) continue;
          const id = identity?.get(ad.adId);
          const extra: string[] = [];
          if (id?.status && OFF_STATUSES.has(id.status.toUpperCase())) extra.push("switched off");
          if (id?.learningStage === "LEARNING" || id?.learningStage === "LEARNING_LIMITED") {
            extra.push(id.learningStage === "LEARNING" ? "ad set still in Meta's learning phase" : "ad set learning limited");
          }
          if (id?.creativeType && id.creativeType !== "unknown") extra.push(id.creativeType);
          if (id?.title) extra.push(`headline "${id.title.slice(0, 80)}"`);
          ads.push({
            id: ad.adId,
            name: ad.adName || id?.adName || "(unnamed ad)",
            where: `${c.campaignName} › ${set.adsetName}`,
            spend: ad.spend,
            impressions: ad.impressions,
            clicks: ad.linkClicks,
            result: ad.result,
            counts: ad.counts,
            costs: ad.costs,
            extra,
          });
        }
      }
    }
  } else if (data.platform === "tiktok") {
    if (data.creativesError) return "TikTok's ad-level figures could not be loaded just now. Say the ad breakdown is unavailable.";
    if (!data.adLevelSynced) return "TikTok ad-level figures have never been synced for this client, so no ad can be named. Say so.";
    for (const c of data.tiktokCreatives) {
      if (!c.creativeKey) continue;
      const extra: string[] = [];
      if (c.creativeType && c.creativeType !== "unknown") extra.push(c.creativeType);
      if (c.adCount > 1) extra.push(`runs as ${c.adCount} ads`);
      if (c.adText) extra.push(`text "${c.adText.slice(0, 80)}"`);
      ads.push({
        id: c.creativeKey,
        name: c.adName || "(unnamed ad)",
        where: c.campaignNames.slice(0, 2).join(", "),
        spend: c.totals.spend,
        impressions: c.totals.impressions,
        clicks: c.totals.clicks,
        result: c.results ? { label: c.results.type.label, count: c.results.count, costPer: c.results.costPer, decimals: c.results.type.decimals } : null,
        counts: null,
        costs: null,
        extra,
      });
    }
  } else {
    return "Google figures are held per campaign only — there are no ad-level figures for Google. Use get_campaigns instead.";
  }

  // Before ad-level history began, no ad row is held: that is missing data, not idle ads.
  if (since && data.range.endKey < since) {
    return `Ad-level figures are held from ${day(since)} only, after this period ends, so no ad can be named for it. Say so — it does not mean no ad spent.`;
  }
  if (since && data.range.startKey < since) {
    lines.push(
      `Ad-level figures are held from ${day(since)} only, after this period starts: spend before then is not split by ad. Say so if you name an ad's figures.`,
    );
  }
  ads = ads.filter((a) => a.spend > 0 || (a.result?.count ?? 0) > 0 || (a.counts?.new_lead ?? 0) > 0);
  if (ads.length === 0) {
    lines.push("No ad spent anything in this period.");
    return lines.join("\n");
  }
  // CRM counts rank only Meta's ads, and only where a CRM counts anything.
  const crmSort = sortBy === "crm_leads" || sortBy === "cost_per_lead";
  const crmRankable = crmCounts(data) && data.platform === "meta";
  const by: AdSort = crmSort && !crmRankable ? "spend" : sortBy;
  if (by !== sortBy) {
    lines.push(
      `Ads cannot be ranked by CRM leads here: ${
        data.platform === "meta" ? "the CRM counts nothing for this client" : "TikTok ads carry no CRM counts"
      }. Ranked by spend instead.`,
    );
  }
  /*
   * Results of different kinds are never ranked against each other: a $0.17
   * Instagram profile visit is not a cheaper lead than a $45 website lead. By
   * results or their cost, only the account's main kind is ranked, and the
   * ads counting something else are named as left out.
   */
  let pool = ads;
  let kindNote: string | null = null;
  if (by === "cost_per_result" || by === "results") {
    const spendByKind = new Map<string, number>();
    for (const a of ads) {
      if (a.result && a.result.count > 0) spendByKind.set(a.result.label, (spendByKind.get(a.result.label) ?? 0) + a.spend);
    }
    const headline = data.results?.type?.label;
    const main =
      headline && spendByKind.has(headline) ? headline : [...spendByKind.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
    if (main && spendByKind.size > 1) {
      pool = ads.filter((a) => !a.result || a.result.count <= 0 || a.result.label === main);
      const others = [...spendByKind.keys()].filter((k) => k !== main).map((k) => k.toLowerCase());
      const left = ads.length - pool.length;
      kindNote = `Ranked on ${main.toLowerCase()} only, the account's main result. ${left} ad${left === 1 ? " counts" : "s count"} a different result (${others.join(", ")}) and ${left === 1 ? "is" : "are"} left out: a cost per ${others[0]} is not a cost per ${main.toLowerCase().replace(/s$/, "")}.`;
    }
  }
  const sorted = sortAds(pool, by);
  const clickNoun = data.platform === "meta" ? "link clicks" : "clicks";

  lines.unshift(
    `${ads.length} ad${ads.length === 1 ? "" : "s"} ran in this period${
      data.platform === "tiktok" ? " (TikTok ads grouped by the video or image they show)" : ""
    }; ${SORT_NOTE[by]}. A cost from one or two results is noise: say so if you name one.`,
  );
  if (kindNote) lines.push(kindNote);
  if (data.platform === "tiktok") lines.push("TikTok ads carry no CRM counts: their results are TikTok's own.");
  for (const a of sorted.slice(0, ADS_LIMIT)) {
    const parts = [deliveryText(a.spend, a.impressions, a.clicks, money, clickNoun)];
    const res = resultText(a.result, money);
    if (res) parts.push(`Results: ${res}`);
    if (a.counts && a.costs) {
      const crm = crmText(data, a.counts, a.costs, money);
      if (crm) parts.push(crm);
    }
    if (a.extra.length) parts.push(a.extra.join(", "));
    const status = lastSpend ? ` [${runningNote(lastSpend.get(a.id), today)}]` : "";
    lines.push(`- ${a.name} (in ${a.where})${status}: ${parts.join(" · ")}`);
  }
  if (sorted.length > ADS_LIMIT) lines.push(`… and ${sorted.length - ADS_LIMIT} more ads, not listed.`);
  const unranked = pool.length - sorted.length;
  if (unranked > 0) {
    lines.push(`${unranked} other ad${unranked === 1 ? " is" : "s are"} not ranked here: no figure to rank by.`);
  }
  return lines.join("\n");
}

/* ------------------------------------------------------------------ *
 * Audience
 * ------------------------------------------------------------------ */

export const AUDIENCE_SPLITS = ["app", "placement", "age", "gender", "region", "device"] as const;
export type AudienceSplit = (typeof AUDIENCE_SPLITS)[number];

const SPLIT_NAME: Record<AudienceSplit, string> = {
  app: "app (Facebook, Instagram and the rest — placements added up)",
  placement: "placement",
  age: "age",
  gender: "gender",
  region: "region",
  device: "device",
};

/** Placements added up by the app they run in: "Instagram · Reels" → "Instagram". */
function byApp(segments: readonly BreakdownSegment[]): BreakdownSegment[] {
  const out = new Map<string, BreakdownSegment>();
  for (const s of segments) {
    const app = s.value.split(" · ")[0].trim() || s.value;
    const held = out.get(app);
    if (!held) {
      out.set(app, { ...s, value: app, benchmark: { verdict: "none" }, reach: null, shareOfSegmented: null });
    } else {
      held.spend += s.spend;
      held.impressions += s.impressions;
      held.linkClicks += s.linkClicks;
      held.leads += s.leads;
    }
  }
  return [...out.values()].map((s) => ({ ...s, cpLead: div(s.spend, s.leads) })).sort((a, b) => b.spend - a.spend);
}

function benchmarkText(s: BreakdownSegment): string | null {
  const b = s.benchmark;
  if (b.verdict === "cheaper") return `cheaper per lead than the average here (${pct(b.gap, 0)})`;
  if (b.verdict === "costlier") return `dearer per lead than the average here (+${pct(b.gap, 0)})`;
  if (b.verdict === "no_leads") return `no leads, where about ${formatNumber(b.expectedLeads)} would be expected at the average cost`;
  return null;
}

export function renderAudience(data: DashboardData, split: AudienceSplit): string {
  if (data.platform !== "meta") {
    return "Audience splits (age, gender, region, placement, device) are held for Facebook / Meta only.";
  }
  const money = (v: number | null) => formatCurrency(v, data.client.currency);
  const b = data.breakdowns;
  if (!b?.everSynced) return "Audience splits have never been synced for this client. Say so.";
  const key: BreakdownKey = split === "app" ? "placement" : split;
  const group = b.groups.find((g) => g.key === key);
  if (!group || group.missing || group.segments.length === 0) {
    return `No ${split === "app" ? "placement" : split} split is held for this period.`;
  }

  const segments = split === "app" ? byApp(group.segments) : group.segments;
  const lines = [
    `Facebook / Meta by ${SPLIT_NAME[split]}. Leads here are Meta's own count of every kind of lead, NOT the CRM's — the CRM cannot be split this way.`,
    group.unsegmentedSpend > 0.005
      ? `Meta leaves out small groups for privacy, so these add up to ${money(group.segmentedSpend)} of the ${money(b.totalSpend)} spent; ${money(group.unsegmentedSpend)} is not split. Never add them up and call it the total.`
      : `These groups add up to the whole ${money(b.totalSpend)} spent.`,
  ];
  if (group.cpLead != null) lines.push(`Average across these groups: ${money(group.cpLead)} per lead.`);
  const shown = segments.slice(0, LIST_LIMIT);
  for (const s of shown) {
    const share = pct(div(s.spend, group.segmentedSpend));
    const parts = [
      `${money(s.spend)} spend${share ? ` (${share} of the split spend)` : ""}`,
      `${formatNumber(s.impressions)} impressions`,
      `${formatNumber(s.linkClicks)} link clicks`,
      `${formatNumber(s.leads)} leads${s.cpLead != null && s.leads > 0 ? ` at ${money(s.cpLead)} each` : ""}`,
    ];
    if (s.reach != null) parts.push(`${formatNumber(s.reach)} people reached`);
    const verdict = benchmarkText(s);
    if (verdict) parts.push(verdict);
    lines.push(`- ${s.value}: ${parts.join(" · ")}`);
  }
  if (segments.length > shown.length) lines.push(`… and ${segments.length - shown.length} more, not listed.`);
  return lines.join("\n");
}

/* ------------------------------------------------------------------ *
 * How fresh the data is
 * ------------------------------------------------------------------ */

export interface PlatformStatus {
  label: string;
  /** When the dashboard's figures for it were last refreshed, of any kind; undefined when that couldn't be read. */
  syncedAt: Date | null | undefined;
  /** The last full nightly pull. */
  reconciledAt: Date | null;
  /** The latest finished day a full pull has read whole. */
  through: string | null;
  /** The first day held; null when nothing is held at all, undefined when that couldn't be read. */
  firstKey: string | null | undefined;
  lastSpend: { dateKey: string; spend: number } | null;
  currency: string;
  lastAttempt: { status: "running" | "success" | "failed"; startedAt: Date } | null;
}

export interface CrmStatus {
  connected: boolean;
  lastEventAt: Date | null;
}

/** "11 Dec, 9:12 am". */
export function clockLabel(at: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("day")} ${get("month")}, ${get("hour")}:${get("minute")} ${get("dayPeriod").toLowerCase()}`;
}

/** "28 minutes ago", "5 hours ago", "3 days ago". */
export function agoLabel(at: Date, now: Date): string {
  const mins = Math.max(0, Math.round((now.getTime() - at.getTime()) / 60_000));
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"} ago`;
  // Whole hours and days gone, as a person counts them: 3½ hours ago is "3 hours ago".
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

export function renderDataStatus(opts: {
  clientName: string;
  tz: string;
  now: Date;
  today: string;
  platforms: readonly PlatformStatus[];
  crm: CrmStatus;
}): string {
  const { tz, now, today } = opts;
  const when = (at: Date) => `${clockLabel(at, tz)} (${agoLabel(at, now)})`;
  const yesterday = shiftDateKey(today, -1);
  const lines = [`DATA STATUS for ${opts.clientName}, checked ${clockLabel(now, tz)} (${tz}).`];

  for (const p of opts.platforms) {
    lines.push("", `${p.label}:`);
    // Each only when what it rests on was read: a failed lookup claims neither.
    if (p.firstKey === null && p.syncedAt === null && !p.reconciledAt) {
      lines.push(
        "- NEVER SYNCED: the account is connected, but no figures have ever been loaded for it. Say it hasn't synced yet — not that it has no data that far back, and not that it spent nothing.",
      );
    } else if (p.firstKey === null && (p.syncedAt || p.reconciledAt)) {
      lines.push("- No ad figures recorded at all: the account has synced, but no ad activity has ever been loaded for it.");
    }
    lines.push(
      p.syncedAt
        ? `- Figures last refreshed: ${when(p.syncedAt)}`
        : p.syncedAt === null
          ? "- Figures last refreshed: never"
          : "- Figures last refreshed: unknown (it couldn't be read just now)",
    );
    if (p.reconciledAt) lines.push(`- Last full nightly sync: ${when(p.reconciledAt)}`);
    if (!p.through && p.firstKey) {
      lines.push("- Complete through: unknown — BEHIND: no full sync has read a finished day in the last 120 days. Say the data is out of date.");
    }
    if (p.through) {
      if (p.through >= yesterday) lines.push(`- Complete through: ${day(p.through)} (yesterday) — up to date`);
      else if (p.through === shiftDateKey(yesterday, -1)) {
        lines.push(
          `- Complete through: ${day(p.through)}. Yesterday (${day(yesterday)}) is still loading — normal until the morning's full sync — so its figures are partial.`,
        );
      } else {
        lines.push(`- Complete through: ${day(p.through)} only — BEHIND: the days after it have not been fully read. Say the data is out of date.`);
      }
    }
    if (p.lastAttempt?.status === "failed") {
      lines.push(`- The latest sync attempt FAILED (${when(p.lastAttempt.startedAt)}): figures may be behind until one succeeds. Point to the Connections page.`);
    }
    if (p.firstKey) lines.push(`- Figures held from: ${day(p.firstKey)}`);
    const ls = p.lastSpend;
    lines.push(
      !ls
        ? "- Last day with any spend: none on record"
        : ls.dateKey >= today
          ? `- Last day with any spend: today, ${day(ls.dateKey)} (${formatCurrency(ls.spend, p.currency)} so far — today is still filling in)`
          : `- Last day with any spend: ${ls.dateKey === yesterday ? "yesterday, " : ""}${day(ls.dateKey)} (${formatCurrency(ls.spend, p.currency)} that day)${
              // Not while yesterday may still be loading: that is a wait, not a stop.
              ls.dateKey < shiftDateKey(today, -2) ? " — nothing spent since" : ""
            }`,
    );
  }

  lines.push("", "CRM (GoHighLevel):");
  if (!opts.crm.connected) lines.push("- No CRM is connected, so leads and appointments are not tracked.");
  else lines.push(opts.crm.lastEventAt ? `- Last update received: ${when(opts.crm.lastEventAt)}` : "- No update has been received yet.");
  return lines.join("\n");
}
