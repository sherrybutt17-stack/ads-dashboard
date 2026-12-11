import { z } from "zod";
import type { Client } from "@/db/schema";
import { loadDashboard, type DashboardData } from "@/lib/metrics/dashboard";
import { buildInsights } from "@/lib/metrics/insights";
import { loadPacing, type MonthPacing } from "@/lib/budgets";
import { formatCurrency } from "@/lib/metrics/compute";
import { monthLabel } from "@/lib/commentary/model";
import { PLATFORM_LABEL, type AdPlatform } from "@/lib/platforms";
import {
  getAdDataExtent,
  getLastSpendDay,
  getLastSpendDays,
  getLastSyncAttempt,
  getSyncCoverage,
  yesterdayStillLoading,
} from "@/lib/metrics/queries";
import { getMetaAdIdentity, getPlatformResults, getTiktokAdCoverage } from "@/lib/metrics/board-queries";
import { platformCurrencyAndSync } from "@/lib/metrics/currency";
import { resultsHeadline } from "@/lib/metrics/results";
import type { RowResult } from "@/lib/metrics/campaign-stages";
import { crmConnected } from "@/lib/crm-connected";
import { MAX_RANGE_DAYS, dayLabel, rangeLabel, shiftDateKey, todayKey, windowFromKeys } from "@/lib/dates";
import { addAskFacts, buildBrief, renderBrief, type AllowedFigure, type FigureKind } from "../brief";
import { blankNonFigures } from "../verify";
import { ASK_PERIODS, endPeriodAt, periodRefusal, resolveAskPeriod, type AskPeriod } from "./periods";
import { CALC_UNITS, calcKind, calculate, type CalcUnit } from "./calc";
import {
  AD_SORTS,
  AUDIENCE_SPLITS,
  renderAds,
  renderAudience,
  renderCampaigns,
  renderDataStatus,
  type AdSort,
  type AudienceSplit,
  type PlatformStatus,
} from "./views";
import type { AskSource } from "./shared";

/**
 * What Ask can look up, and the code that looks it up.
 *
 * ── 🔴 The model never sees a lead ──────────────────────────────────────
 *
 * Every lookup returns text built from the dashboard's own figures — the
 * allowlisted, PII-free brief (`renderBrief(buildBrief(...))`) and the
 * campaign, ad, audience and freshness views (`./views`): counts, money,
 * rates, campaign and ad names, and what the data cannot support. The
 * dashboard data they are built from DOES hold lead names and phone numbers
 * (`DashboardData.leads`, the aging and uncalled lists); none of it is ever
 * serialised. Nothing here hands the model a person.
 *
 * ── Every figure the model saw is one it may repeat ─────────────────────
 *
 * Each result carries the figures it contains, and `verifyFigures` checks the
 * answer against them afterwards. Built from two sources: the brief's own
 * `allowed` list (which includes the magnitudes of changes, never printed),
 * and every number in the text the model actually read, with its marker, so
 * "the last 30 days" or a pacing figure is not flagged for being correct.
 * The calculator's result is a figure too — and its inputs must be ones.
 *
 * 🔴 Dates are blanked first, exactly as `verifyFigures` blanks them in the
 * answer. Otherwise every day and month in a label ("4 Nov – 3 Dec") would
 * become an allowed figure, and an invented "4 new leads" would pass.
 */

export const TOOL_PERFORMANCE = "get_performance";
export const TOOL_PACING = "get_budget_pacing";
export const TOOL_CAMPAIGNS = "get_campaigns";
export const TOOL_ADS = "get_ads";
export const TOOL_AUDIENCE = "get_audience";
export const TOOL_STATUS = "get_data_status";
export const TOOL_CALCULATE = "calculate";

export interface ToolContext {
  client: Client;
  /** The platforms this client has a live account on — the only ones a tool accepts. */
  platforms: readonly AdPlatform[];
  now: Date;
  /** Every figure returned so far for this question — what the calculator may use. */
  figures?: () => readonly AllowedFigure[];
  /** One dashboard load per platform and period, shared by one question's lookups. */
  cache?: Map<string, Promise<unknown>>;
  /** The currencies the lookups so far were priced in — money in two is never summed. */
  currencies?: Set<string>;
}

export interface ToolResult {
  text: string;
  figures: AllowedFigure[];
  source: AskSource | null;
  isError: boolean;
  /**
   * The period asked about has no ad data held at all, so its zeros mean
   * "not recorded". The engine then refuses a $0 in the WHOLE answer, not
   * just against this result's figures.
   */
  noAdData?: boolean;
}

/** A tool as the model is shown it: a JSON Schema for its arguments, strict. */
export interface AskToolDef {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
}

const PERIOD_HELP = `One of ${ASK_PERIODS.join(", ")} — the last N days end yesterday (or the day before, while yesterday's data is still loading); this_month and this_week run from their first day to yesterday; weeks run Monday to Sunday. Or a calendar month written YYYY-MM (2026-10), one day written YYYY-MM-DD, or any range of up to ${MAX_RANGE_DAYS} days written YYYY-MM-DD..YYYY-MM-DD — for a week counted another way, give its dates.`;

/** The tool definitions, with each platform list narrowed to this client's. */
export function askTools(platforms: readonly AdPlatform[]): AskToolDef[] {
  const platformList = [...platforms];
  const adLevel = platformList.filter((p) => p !== "google");
  const platform = (list: AdPlatform[]) => ({ type: "string", enum: list, description: "The ad platform." });
  const period = { type: "string", description: PERIOD_HELP };
  const tools: AskToolDef[] = [];

  if (platformList.length > 0) {
    tools.push(
      {
        name: TOOL_PERFORMANCE,
        description:
          "Get this client's headline figures for ONE ad platform over ONE period, from the agency's dashboard: ad spend, impressions, clicks, cost per click, cost per 1,000 impressions, average spend per day, click-through rate, the platform's own count of leads or results and what each cost, then from the CRM leads, cost per lead, appointments, shows, no-shows, closed deals, revenue where it is tracked, booking, show, no-show and close rates, the CRM funnel, the top campaigns by spend, notable changes, unusual days, and what the data cannot support. Each headline figure comes with its change against the previous period of the same length. Call it once per platform you need, and again with another period to compare periods.",
        parameters: {
          type: "object",
          properties: { platform: platform(platformList), period },
          required: ["platform", "period"],
          additionalProperties: false,
        },
      },
      {
        name: TOOL_CAMPAIGNS,
        description:
          "Get EVERY campaign on ONE ad platform over ONE period: spend, impressions, clicks, click-through rate, cost per click, the platform's own results and cost per result, the CRM's leads, appointments, shows and closed deals per campaign with the cost of each, the dashboard's keep-or-stop verdict, and whether each campaign is running now (from the last day it spent). Use it for any question about a particular campaign, to compare campaigns, or before recommending one.",
        parameters: {
          type: "object",
          properties: { platform: platform(platformList), period },
          required: ["platform", "period"],
          additionalProperties: false,
        },
      },
    );
    if (adLevel.length > 0) {
      tools.push({
        name: TOOL_ADS,
        description:
          "Get the individual ads on ONE platform over ONE period (Google has none: its figures are per campaign), ranked by sort_by: spend, results, cost_per_result (cheapest first), ctr, crm_leads, or cost_per_lead (cheapest first). Each ad comes with its campaign, spend, impressions, clicks, click-through rate, cost per click, the platform's own results and cost per result, the CRM's leads and appointments (Meta), its headline or text, and whether it is running now. Use it for the best, worst or cheapest ad or creative.",
        parameters: {
          type: "object",
          properties: {
            platform: platform(adLevel),
            period,
            sort_by: { type: "string", enum: [...AD_SORTS], description: "How to rank the ads. Use spend unless the question asks otherwise." },
          },
          required: ["platform", "period", "sort_by"],
          additionalProperties: false,
        },
      });
    }
    if (platformList.includes("meta")) {
      tools.push({
        name: TOOL_AUDIENCE,
        description:
          "Get Facebook / Meta's figures for ONE period split by app (Facebook against Instagram and the rest), placement, age, gender, region or device: spend, impressions, link clicks, Meta's own lead count and cost per lead for each group, and which groups are notably cheaper or dearer than the average. Meta only. The CRM's leads cannot be split this way.",
        parameters: {
          type: "object",
          properties: {
            period,
            split: { type: "string", enum: [...AUDIENCE_SPLITS], description: "How to split the figures." },
          },
          required: ["period", "split"],
          additionalProperties: false,
        },
      });
    }
    tools.push({
      name: TOOL_PACING,
      description:
        "Get this month's budget pacing for ONE ad platform: the agreed monthly budget, the spend so far, where spending is projected to finish, how far over or under budget that is, and the daily spend that would land on budget.",
      parameters: {
        type: "object",
        properties: { platform: platform(platformList) },
        required: ["platform"],
        additionalProperties: false,
      },
    });
  }

  tools.push(
    {
      name: TOOL_STATUS,
      description:
        "Check how up to date this client's figures are: for each ad platform, when its figures were last refreshed, the last full sync, the last complete day, whether yesterday is still loading, the first day held and the last day anything was spent; and when the CRM last sent an update. Use it for \"is the data up to date?\", \"when did we last run ads?\", and before putting a sudden drop down to the ads.",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    },
    {
      name: TOOL_CALCULATE,
      description:
        "Work out a figure from figures the other tools returned: a sum, a difference, an average, a ratio or a percentage. Every number in the expression must be a figure a tool returned (or the question gave), written exactly as it was given — except 100 (for a percentage) and 1000 (for a cost per thousand), which may multiply or divide, and N when dividing a sum of N figures to average them. Never add the CRM's leads, appointments, shows, deals or revenue across ad platforms: one person can be counted on more than one. Use it for EVERY figure you work out; one worked out in your head is flagged to the reader as unverified.",
      parameters: {
        type: "object",
        properties: {
          expression: {
            type: "string",
            description: "Numbers and + - * / ( ) only, e.g. (1234.56 - 987.10) / 987.10 * 100.",
          },
          unit: {
            type: "string",
            enum: [...CALC_UNITS],
            description: "What the result is: money, percent (already multiplied by 100), count, or number.",
          },
        },
        required: ["expression", "unit"],
        additionalProperties: false,
      },
    },
  );
  return tools;
}

/* ------------------------------------------------------------------ *
 * Figures the model may repeat
 * ------------------------------------------------------------------ */

/** The same token rule `verifyFigures` reads answers with. */
const FIGURE = /([$£€]\s?)?(-?\d[\d,]*(?:\.\d+)?)\s*(%|×|x\b)?/g;

/**
 * Every number in a piece of text the model was given, with the kind its
 * marker gives it, dates left out.
 *
 * Each figure is named after its own line ("Meta: Ad spend"), so a flag can
 * say which figure an answer's number was closest to. Pass `label` to name
 * them all one thing — the question's numbers are "the question".
 */
export function figuresInText(
  text: string,
  opts: { label?: string; prefix?: string } = {},
): AllowedFigure[] {
  const out: AllowedFigure[] = [];
  for (const line of text.split("\n")) {
    const named = line.replace(/^[\s-]+/, "").split(":")[0].trim().slice(0, 60);
    const label = opts.label ?? (opts.prefix ? `${opts.prefix}: ${named}` : named);
    for (const m of blankNonFigures(line).matchAll(FIGURE)) {
      const [, currency, digits, suffix] = m;
      const value = Number(digits.replace(/,/g, ""));
      if (!Number.isFinite(value)) continue;
      const kind: FigureKind = currency
        ? "money"
        : suffix === "%"
          ? "percent"
          : suffix
            ? "multiple"
            : "count";
      out.push({ value, kind, label });
      // A negative change is also stated by its size: "down 12%".
      if (value < 0) out.push({ value: Math.abs(value), kind, label: `${label} (size)` });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Running a tool
 * ------------------------------------------------------------------ */

const PeriodInput = z.object({ platform: z.string(), period: z.string() }).strict();
const PacingInput = z.object({ platform: z.string() }).strict();
const AdsInput = z.object({ platform: z.string(), period: z.string(), sort_by: z.enum(AD_SORTS) }).strict();
const AudienceInput = z.object({ period: z.string(), split: z.enum(AUDIENCE_SPLITS) }).strict();
const CalcInput = z.object({ expression: z.string(), unit: z.enum(CALC_UNITS) }).strict();

function errorResult(text: string): ToolResult {
  return { text, figures: [], source: null, isError: true };
}

/** A money figure of zero — what "$0 spent" would be checked against. */
export function isZeroMoney(f: AllowedFigure): boolean {
  return f.value === 0 && f.kind === "money";
}

function platformOf(value: string, ctx: ToolContext): AdPlatform | null {
  return (ctx.platforms as readonly string[]).includes(value) ? (value as AdPlatform) : null;
}

function connectedList(ctx: ToolContext): string {
  return ctx.platforms.map((p) => `${p} (${PLATFORM_LABEL[p]})`).join(", ");
}

/**
 * Runs one tool call. Never throws: a failure becomes an error result the
 * model can read and work around ("that period isn't available"), because a
 * thrown error would lose the whole answer over one lookup.
 */
export async function runTool(
  name: string,
  input: unknown,
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    switch (name) {
      case TOOL_PERFORMANCE:
        return await performance(input, ctx);
      case TOOL_CAMPAIGNS:
        return await campaigns(input, ctx);
      case TOOL_ADS:
        return await ads(input, ctx);
      case TOOL_AUDIENCE:
        return await audience(input, ctx);
      case TOOL_PACING:
        return await pacing(input, ctx);
      case TOOL_STATUS:
        return await dataStatus(ctx);
      case TOOL_CALCULATE:
        return calc(input, ctx);
      default:
        return errorResult(`There is no tool called ${name}.`);
    }
  } catch (err) {
    console.error(`[ask] ${name} failed:`, err);
    return errorResult(
      "Those figures could not be loaded just now. Answer with what you already have, or say the figures are unavailable.",
    );
  }
}

/**
 * The period asked for, ended on the last day whose ad data is whole.
 *
 * For a US client, yesterday is half a day of spend until the platform's
 * morning sync, so "the last 7 days" read low and its last day looked like a
 * collapse (10 Dec 2026). A rolling period or a period so far then ends a day
 * earlier and says which day it left out, and its comparison is against whole
 * days again. A fixed period — a finished month, a named day or range — stays
 * whole, and the brief marks its incomplete day. A sync further behind than
 * one morning is a broken pipe: nothing is moved, and the brief says from
 * which day the data is missing.
 */
async function wholeDays(
  asked: AskPeriod,
  platform: AdPlatform,
  ctx: ToolContext,
): Promise<{ period: AskPeriod; leftOut: string | null }> {
  const same = { period: asked, leftOut: null };
  if (asked.kind === "fixed") return same;
  const tz = ctx.client.timezone;
  const today = todayKey(tz, ctx.now);
  const yesterday = shiftDateKey(today, -1);
  if (asked.endKey !== yesterday) return same;
  if (!(await yesterdayStillLoading(ctx.client.id, tz, platform, ctx.now))) return same;
  const period = endPeriodAt(asked, shiftDateKey(yesterday, -1), today);
  return period ? { period, leftOut: yesterday } : same;
}

/** One platform's dashboard over one period, and what is held for it. */
interface PeriodLoad {
  platform: AdPlatform;
  name: string;
  period: AskPeriod;
  leftOut: string | null;
  data: DashboardData;
  extent: { firstKey: string; lastKey: string } | null | undefined;
  /**
   * Read only when nothing at all is held for the platform: whether any sync
   * has run for it. Undefined when that is not read or cannot be.
   */
  everSynced: boolean | undefined;
  /** No ad data is held for any of the period: its zeros mean "not recorded". */
  noData: boolean;
  /** Ad data is held for only the end of the period. */
  partlyHeld: boolean;
  /** The equal stretch before the period was never synced, so no change can be measured. */
  comparisonUnheld: boolean;
}

/**
 * Resolves a platform and a period and loads the dashboard for them — once per
 * question, whichever lookups ask: the headline figures and the campaign list
 * for the same period are one load.
 */
async function loadPeriod(platformArg: string, periodArg: string, ctx: ToolContext): Promise<PeriodLoad | ToolResult> {
  const platform = platformOf(platformArg, ctx);
  if (!platform) {
    return errorResult(`This client has no live ${platformArg} account. Connected: ${connectedList(ctx)}.`);
  }
  const tz = ctx.client.timezone;
  const asked = resolveAskPeriod(periodArg, tz, ctx.now);
  if (!asked) return errorResult(periodRefusal(periodArg, tz, ctx.now));

  const key = `period|${platform}|${asked.id}|${asked.startKey}|${asked.endKey}`;
  const cached = ctx.cache?.get(key) as Promise<PeriodLoad> | undefined;
  if (cached) return cached;
  const load = (async (): Promise<PeriodLoad> => {
    const { period, leftOut } = await wholeDays(asked, platform, ctx);
    /*
     * 🔴 `sections: new Set()` — only what Ask reads. Every skippable section
     * (heatmaps, speed-to-lead, lead aging, uncalled leads, duplicates) is
     * skipped: they are queries Ask never uses, and several return lead names
     * and phone numbers.
     */
    const [data, extent] = await Promise.all([
      loadDashboard(ctx.client, { startKey: period.startKey, endKey: period.endKey, sections: new Set() }, platform),
      // `undefined` when it cannot be read: then nothing is claimed either way.
      getAdDataExtent(ctx.client.id, platform).catch(() => undefined),
    ]);
    ctx.currencies?.add(data.client.currency);
    /*
     * Nothing held at all is two different things — an account that has never
     * synced, and one that synced with nothing to record — and neither is
     * "the data doesn't go back that far" (the never-synced account said so).
     */
    const everSynced =
      extent === null
        ? await platformCurrencyAndSync(ctx.client, platform)
            .then((s) => Boolean(s.syncedAt ?? RECONCILED[platform](ctx.client)))
            .catch(() => undefined)
        : undefined;
    const noData = extent === null || (extent !== undefined && period.endKey < extent.firstKey);
    const partlyHeld = !noData && !!extent && period.startKey < extent.firstKey;
    /*
     * The period is covered, but the equal stretch before it — what every
     * change and headline is measured against — is not: its missing days would
     * count as nothing spent, so "+100%" would be an artefact of the sync.
     */
    const comparisonUnheld =
      !noData && !partlyHeld && !!extent && !period.includesToday && shiftDateKey(period.startKey, -period.days) < extent.firstKey;
    return {
      platform,
      name: PLATFORM_LABEL[platform],
      period,
      leftOut,
      data,
      extent,
      everSynced,
      noData,
      partlyHeld,
      comparisonUnheld,
    };
  })();
  ctx.cache?.set(key, load);
  return load;
}

function isError(x: PeriodLoad | ToolResult): x is ToolResult {
  return "isError" in x;
}

/** The two lines every period lookup starts with. */
function periodHeader(l: PeriodLoad, comparing: boolean): string {
  const { period, leftOut, name } = l;
  return [
    `PLATFORM: ${name}`,
    `PERIOD: ${period.name} — ${period.label}, ${period.days} day${period.days === 1 ? "" : "s"}.${
      leftOut
        ? ` ${dayLabel(leftOut)} is left out because its ${name} data is still loading: say the figures run to ${dayLabel(period.endKey)}.`
        : ""
    }${comparing ? ` Changes compare with the ${period.days === 1 ? "day" : `${period.days} days`} before it.` : ""}`,
  ].join("\n");
}

/**
 * Why a period's advertising figures all read zero, said the way that is true:
 * the account has never synced, it synced with nothing to record, or the
 * period is before the data starts.
 */
function noDataNote(l: PeriodLoad): string {
  const { name, extent } = l;
  const NAME = name.toUpperCase();
  const never = "never say the data doesn't go back that far, and never report zero spend or zero leads";
  if (extent === null && l.everSynced === false) {
    return `THIS ${NAME} ACCOUNT HAS NEVER SYNCED: it is connected, but no ${name} figures have ever been loaded for this client. Every advertising figure here reads as zero because nothing was loaded, NOT because nothing was spent. Say the ${name} account hasn't synced yet, so there are no ${name} figures to report — ${never}.`;
  }
  if (extent === null) {
    return `NO ${NAME} AD FIGURES ARE RECORDED FOR THIS CLIENT AT ALL${
      l.everSynced ? ": the account has synced, but no ad activity has ever been loaded for it" : ""
    }. Every advertising figure here reads as zero because nothing is recorded, not because a zero was measured. Say no ${name} ad activity has been recorded for this account — ${never}.`;
  }
  // The dashboard's out-of-range case: zeros that mean "not held", not "spent nothing".
  return `NO ${NAME} AD DATA IS HELD FOR THIS PERIOD${
    extent ? ` — the dashboard holds ${name} figures from ${rangeLabel(extent.firstKey, extent.firstKey)} onward` : ""
  }. Every advertising figure here reads as zero because nothing was recorded, NOT because nothing was spent. Say the data does not go back that far; never report zero spend or zero leads for this period.`;
}

/** What a lookup cannot know about the period it was asked for, as hard constraints. */
function periodNotes(l: PeriodLoad, ctx: ToolContext, opts: { comparison: boolean }): string[] {
  const { name, extent, period } = l;
  const notes: string[] = [];
  if (l.noData) {
    notes.push(noDataNote(l));
  } else if (l.partlyHeld && extent) {
    notes.push(
      `${name} figures are held only from ${rangeLabel(extent.firstKey, extent.firstKey)}, after this period starts, so its advertising totals cover only part of it. Say so if you quote them.${
        opts.comparison
          ? ` No change against the ${period.days === 1 ? "day" : `${period.days} days`} before it is given: those days were never synced, so any change would be measured against nothing recorded. Do not compare with the previous period.`
          : ""
      }`,
    );
  } else if (opts.comparison && l.comparisonUnheld && extent) {
    notes.push(
      `No change against the ${period.days} days before this period is given: those days start before ${name} figures are held (from ${rangeLabel(extent.firstKey, extent.firstKey)}), so a comparison would be against days with nothing recorded. Do not compare with the previous period.`,
    );
  }
  if (period.includesToday) {
    notes.push(
      `This period ends today, and today is still in progress: its figures are partial. Do not compare ${period.days === 1 ? "it" : "today"} with a complete day.`,
    );
  }
  if (l.platform === "meta" && ctx.client.paidLeadFilter === "all" && ctx.platforms.length > 1) {
    notes.push(
      "Meta's lead count here is EVERY lead in the CRM, because this client counts all of its leads as Meta's — so it includes leads that came from its other ad platforms. Never set it beside another platform's leads as if they were separate, and never add them together.",
    );
  }
  return notes;
}

function periodSource(l: PeriodLoad): AskSource {
  return { platform: l.platform, platformLabel: l.name, period: l.period.id, label: l.period.label };
}

/** The figures in a lookup's text, with money zeros struck when nothing is held. */
function periodFigures(text: string, l: PeriodLoad, extra: AllowedFigure[] = []): AllowedFigure[] {
  const figures = [
    ...extra,
    ...figuresInText(text, { prefix: l.name }),
    { value: l.period.days, kind: "count" as const, label: "days in the period" },
  ];
  /*
   * With no ad data held, $0 spend means "not recorded". Taking money zeros
   * off the list makes an answer that says "$0 spent" a flagged figure, not
   * merely a disobeyed instruction. Money only: the CRM's counts can genuinely
   * be zero for the same period ("0 closed deals").
   */
  const currency = l.data.client.currency;
  const tagged = figures.map((f) => (f.kind === "money" ? { ...f, currency } : f));
  return l.noData ? tagged.filter((f) => !isZeroMoney(f)) : tagged;
}

async function performance(input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const parsed = PeriodInput.safeParse(input);
  if (!parsed.success) return errorResult("Give a platform and a period.");
  const l = await loadPeriod(parsed.data.platform, parsed.data.period, ctx);
  if (isError(l)) return l;
  const { data } = l;

  /*
   * No comparison at all — no changes, no period-over-period headlines — when
   * it could only mislead: when the period ends today (on the 1st, the month
   * so far is today alone; the dashboard hides "This month" that day for the
   * same reason), when nothing or only part of the period is held, or the
   * stretch before it was never synced (a "+100%" against days with nothing
   * recorded is an artefact of the sync, not a change), and when days of the
   * period are still to load (`incompleteFrom`): a month that ended on a
   * half-loaded day, or a pipe days behind. Left out, rather than only warned
   * about, so a quoted change is a flagged figure.
   */
  const dropComparison =
    l.period.includesToday || l.noData || l.partlyHeld || l.comparisonUnheld || Boolean(data.incompleteFrom);
  const shown = dropComparison ? { ...data, deltas: {} as typeof data.deltas } : data;
  const brief = buildBrief(shown, dropComparison ? [] : buildInsights(data));
  addAskFacts(brief, shown, l.period.days);
  brief.caveats.unshift(...periodNotes(l, ctx, { comparison: true }));

  const text = [periodHeader(l, !dropComparison), "", renderBrief(brief)].join("\n");
  return {
    text,
    figures: periodFigures(text, l, brief.allowed),
    noAdData: l.noData,
    source: periodSource(l),
    isError: false,
  };
}

/** A row's Results in its main type, the way the Ads tab reads them. */
function rowResults(rows: Awaited<ReturnType<typeof getPlatformResults>>): Map<string, RowResult> {
  return new Map(
    rows.flatMap((r) => {
      const h = resultsHeadline(r.byType);
      return h.type ? [[r.key, { label: h.type.label, count: h.count, costPer: h.costPer, decimals: h.type.decimals }] as const] : [];
    }),
  );
}

/** A list lookup's text: its header, what it cannot know, then the list. */
function listText(l: PeriodLoad, ctx: ToolContext, title: string, body: string): string {
  const notes = periodNotes(l, ctx, { comparison: false });
  return [
    periodHeader(l, false),
    "",
    `${title}:`,
    body,
    ...(notes.length ? ["", "WHAT THIS DATA CANNOT SUPPORT — treat each as a hard constraint:", ...notes.map((n) => `  - ${n}`)] : []),
  ].join("\n");
}

async function campaigns(input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const parsed = PeriodInput.safeParse(input);
  if (!parsed.success) return errorResult("Give a platform and a period.");
  const l = await loadPeriod(parsed.data.platform, parsed.data.period, ctx);
  if (isError(l)) return l;
  const window = windowFromKeys(l.period.startKey, l.period.endKey, ctx.client.timezone);
  const [results, lastSpend] = await Promise.all([
    getPlatformResults(l.platform, ctx.client.id, window, "campaign")
      .then(rowResults)
      .catch(() => new Map<string, RowResult>()),
    getLastSpendDays(ctx.client.id, l.platform, "campaign").catch(() => null),
  ]);
  const body = renderCampaigns({ data: l.data, results, lastSpend, today: todayKey(ctx.client.timezone, ctx.now) });
  const text = listText(l, ctx, "CAMPAIGNS", body);
  return { text, figures: periodFigures(text, l), noAdData: l.noData, source: periodSource(l), isError: false };
}

async function ads(input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const parsed = AdsInput.safeParse(input);
  if (!parsed.success) return errorResult(`Give a platform, a period and sort_by (one of ${AD_SORTS.join(", ")}).`);
  if (parsed.data.platform === "google") {
    return errorResult("Google figures are held per campaign only — there are no ad-level figures for Google. Use get_campaigns instead.");
  }
  const l = await loadPeriod(parsed.data.platform, parsed.data.period, ctx);
  if (isError(l)) return l;

  const ids =
    l.platform === "meta"
      ? l.data.campaignStages.rows.flatMap((c) => (c.adsets ?? []).flatMap((s) => s.ads.map((a) => a.adId).filter(Boolean)))
      : l.data.tiktokCreatives.map((c) => c.creativeKey).filter(Boolean);
  const [identity, lastSpend, tiktokSince] = await Promise.all([
    l.platform === "meta" ? getMetaAdIdentity(ctx.client.id, ids).catch(() => null) : Promise.resolve(null),
    getLastSpendDays(ctx.client.id, l.platform, "ad", ids).catch(() => null),
    l.platform === "tiktok"
      ? getTiktokAdCoverage(ctx.client.id).then((c) => c.firstAdDay).catch(() => null)
      : Promise.resolve(null),
  ]);
  const body = renderAds({
    data: l.data,
    sortBy: parsed.data.sort_by as AdSort,
    identity,
    lastSpend,
    today: todayKey(ctx.client.timezone, ctx.now),
    adLevelSince: l.platform === "meta" ? (l.data.campaignStages.adsetSplit?.since ?? null) : tiktokSince,
  });
  const text = listText(l, ctx, "ADS", body);
  return { text, figures: periodFigures(text, l), noAdData: l.noData, source: periodSource(l), isError: false };
}

async function audience(input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const parsed = AudienceInput.safeParse(input);
  if (!parsed.success) return errorResult(`Give a period and a split (one of ${AUDIENCE_SPLITS.join(", ")}).`);
  const l = await loadPeriod("meta", parsed.data.period, ctx);
  if (isError(l)) return l;
  const body = renderAudience(l.data, parsed.data.split as AudienceSplit);
  const text = listText(l, ctx, "AUDIENCE", body);
  return { text, figures: periodFigures(text, l), noAdData: l.noData, source: periodSource(l), isError: false };
}

/** The pacing figures as plain lines, every one a number the model may repeat. */
export function renderPacing(p: MonthPacing, platform: AdPlatform): string {
  const money = (v: number | null) => formatCurrency(v, p.currency);
  const lines = [
    `PLATFORM: ${PLATFORM_LABEL[platform]}`,
    `MONTH: ${monthLabel(p.monthKey)} (${p.daysInMonth} days; ${p.daysRemaining} days left including today)`,
  ];
  /*
   * 🔴 Untrusted spend shows the budget and nothing derived from the spend —
   * as the dashboard's pacing panel does. A projection, a gap or a verdict
   * computed from spend that may be missing is not a weaker figure, it is a
   * wrong one, and every figure printed here is one the model may repeat.
   */
  if (!p.spendTrusted) {
    lines.push(
      "The spend figures cannot be trusted right now: the platform's data is not syncing, so recorded spend may be missing. Say so. Do not judge pacing: give no projection, no over or under figure, no daily target and no verdict.",
    );
    if (p.budget !== null && p.status !== "no_budget") lines.push(`Agreed budget: ${money(p.budget)}`);
    lines.push(`Recorded spend so far (may be incomplete): ${money(p.spendToDate)}`);
    return lines.join("\n");
  }
  if (p.budget === null || p.status === "no_budget") {
    lines.push("No budget is set for this month. Say a budget needs to be set under Monthly budget on the client's Connections page.");
    lines.push(`Spend so far: ${money(p.spendToDate)}`);
    return lines.join("\n");
  }
  lines.push(`Agreed budget: ${money(p.budget)}`);
  lines.push(`Spend so far: ${money(p.spendToDate)}`);
  lines.push(`Budget left: ${money(p.remainingBudget)}`);
  if (p.status === "too_early") {
    lines.push("It is too early in the month to project the finish. Say so.");
    return lines.join("\n");
  }
  lines.push(`Projected finish: ${money(p.projectedSpend)}`);
  if (p.projectedVariance !== null) {
    const v = p.projectedVariance;
    lines.push(`Projected ${v < 0 ? "under" : "over"} budget by: ${money(Math.abs(v))}`);
  }
  if (p.dailyTargetRemaining !== null && p.daysRemaining > 0) {
    lines.push(`Daily spend that lands on budget: ${money(p.dailyTargetRemaining)}`);
  }
  const verdict: Record<string, string> = {
    on_pace: `on pace (spend through ${p.yesterdayLoading ? "the day before yesterday" : "yesterday"} is within 10% of an even daily share of the budget for those days)`,
    under: "underspending",
    over: "overspending",
  };
  if (verdict[p.status]) lines.push(`Verdict: ${verdict[p.status]}`);
  if (p.yesterdayLoading) {
    lines.push("Yesterday's spend is still loading, so it is left out of the pace and the projection. Do not call it a drop.");
  }
  return lines.join("\n");
}

async function pacing(input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const parsed = PacingInput.safeParse(input);
  if (!parsed.success) return errorResult("Give a platform.");
  const platform = platformOf(parsed.data.platform, ctx);
  if (!platform) {
    return errorResult(
      `This client has no live ${parsed.data.platform} account. Connected: ${connectedList(ctx)}.`,
    );
  }
  const p = await loadPacing(ctx.client, platform);
  ctx.currencies?.add(p.currency);
  const text = renderPacing(p, platform);
  return {
    text,
    figures: figuresInText(text, { prefix: `${PLATFORM_LABEL[platform]} pacing` }).map((f) =>
      f.kind === "money" ? { ...f, currency: p.currency } : f,
    ),
    source: {
      platform,
      platformLabel: PLATFORM_LABEL[platform],
      period: "pacing",
      label: `${monthLabel(p.monthKey)} budget`,
    },
    isError: false,
  };
}

const RECONCILED: Record<AdPlatform, (c: Client) => Date | null> = {
  meta: (c) => c.lastMetaReconciledAt,
  google: (c) => c.lastGoogleReconciledAt,
  tiktok: (c) => c.lastTiktokReconciledAt,
};

/** One platform's freshness, each part read on its own so one failure costs one line. */
async function platformStatus(ctx: ToolContext, platform: AdPlatform, today: string): Promise<PlatformStatus> {
  const tz = ctx.client.timezone;
  /*
   * A long look back, so a pipe dead for a week still has a last complete day
   * to report as behind — with the usual 8 days it had none, and the warning
   * vanished exactly when it mattered most (review, 11 Dec 2026).
   */
  const recent = windowFromKeys(shiftDateKey(today, -120), shiftDateKey(today, -1), tz);
  const [sync, coverage, extent, lastSpend, lastAttempt] = await Promise.all([
    platformCurrencyAndSync(ctx.client, platform).catch(() => null),
    getSyncCoverage(ctx.client.id, recent, tz, platform).catch(() => null),
    // `undefined` when it cannot be read: "nothing held" is then not claimed.
    getAdDataExtent(ctx.client.id, platform).catch(() => undefined),
    getLastSpendDay(ctx.client.id, platform).catch(() => null),
    getLastSyncAttempt(ctx.client.id, platform).catch(() => null),
  ]);
  return {
    label: PLATFORM_LABEL[platform],
    syncedAt: sync ? sync.syncedAt : undefined,
    reconciledAt: RECONCILED[platform](ctx.client) ?? null,
    through: coverage?.through ?? null,
    firstKey: extent === undefined ? undefined : (extent?.firstKey ?? null),
    lastSpend,
    currency: sync?.currency ?? ctx.client.metaCurrency ?? "USD",
    lastAttempt,
  };
}

async function dataStatus(ctx: ToolContext): Promise<ToolResult> {
  const tz = ctx.client.timezone;
  const today = todayKey(tz, ctx.now);
  const platforms = await Promise.all(ctx.platforms.map((p) => platformStatus(ctx, p, today)));
  const text = [
    renderDataStatus({
      clientName: ctx.client.name,
      tz,
      now: ctx.now,
      today,
      platforms,
      crm: { connected: crmConnected(ctx.client), lastEventAt: ctx.client.lastWebhookAt ?? null },
    }),
    ...(ctx.platforms.length === 0 ? ["", "This client has no ad account connected, so there are no advertising figures at all."] : []),
  ].join("\n");
  return {
    text,
    figures: figuresInText(text, { prefix: "Data status" }),
    source: { platform: "all", platformLabel: "Data status", period: "status", label: `checked ${dayLabel(today)}` },
    isError: false,
  };
}

function calc(input: unknown, ctx: ToolContext): ToolResult {
  const parsed = CalcInput.safeParse(input);
  if (!parsed.success) return errorResult(`Give an expression and a unit (one of ${CALC_UNITS.join(", ")}).`);
  const { expression, unit } = parsed.data as { expression: string; unit: CalcUnit };
  // Money is written in the currency of the figures it was worked from; this only names one when none does.
  const fallback = [...(ctx.currencies ?? [])][0] ?? ctx.client.metaCurrency ?? "USD";
  const out = calculate(expression, unit, ctx.figures?.() ?? [], fallback);
  if (!out.ok) return errorResult(out.error);
  const kind = calcKind(unit);
  const label = `calculation: ${expression.slice(0, 60)}`;
  const currency = kind === "money" ? (out.currency ?? fallback) : undefined;
  const figures: AllowedFigure[] = [{ value: out.value, kind, label, ...(currency ? { currency } : {}) }];
  if (out.value < 0) figures.push({ value: Math.abs(out.value), kind, label: `${label} (size)`, ...(currency ? { currency } : {}) });
  return {
    text: [`RESULT: ${out.display}`, `Worked out as: ${expression}`, `Using: ${out.operands.join("; ")}`].join("\n"),
    figures,
    source: null,
    isError: false,
  };
}
