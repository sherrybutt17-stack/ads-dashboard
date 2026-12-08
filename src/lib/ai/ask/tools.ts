import { z } from "zod";
import type { Client } from "@/db/schema";
import { loadDashboard } from "@/lib/metrics/dashboard";
import { buildInsights } from "@/lib/metrics/insights";
import { loadPacing, type MonthPacing } from "@/lib/budgets";
import { formatCurrency } from "@/lib/metrics/compute";
import { monthLabel } from "@/lib/commentary/model";
import { PLATFORM_LABEL, type AdPlatform } from "@/lib/platforms";
import { getAdDataExtent } from "@/lib/metrics/queries";
import { rangeLabel, shiftDateKey } from "@/lib/dates";
import { buildBrief, renderBrief, type AllowedFigure, type FigureKind } from "../brief";
import { blankNonFigures } from "../verify";
import { ASK_PERIODS, resolveAskPeriod } from "./periods";
import type { AskSource } from "./shared";

/**
 * The two things Ask can look up, and the code that looks them up.
 *
 * ── 🔴 The model never sees a lead ──────────────────────────────────────
 *
 * `get_performance` returns `renderBrief(buildBrief(...))` and nothing else:
 * the same allowlisted, PII-free brief the written summary is built from —
 * counts, money, rates, campaign names, and what the data cannot support. The
 * dashboard data it is built from DOES hold lead names and phone numbers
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
 *
 * 🔴 Dates are blanked first, exactly as `verifyFigures` blanks them in the
 * answer. Otherwise every day and month in a label ("4 Nov – 3 Dec") would
 * become an allowed figure, and an invented "4 new leads" would pass.
 */

export const TOOL_PERFORMANCE = "get_performance";
export const TOOL_PACING = "get_budget_pacing";

export interface ToolContext {
  client: Client;
  /** The platforms this client has a live account on — the only ones a tool accepts. */
  platforms: readonly AdPlatform[];
  now: Date;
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

/** The tool definitions, with each platform list narrowed to this client's. */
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

export function askTools(platforms: readonly AdPlatform[]): AskToolDef[] {
  const platformList = [...platforms];
  return [
    {
      name: TOOL_PERFORMANCE,
      description:
        "Get this client's figures for ONE ad platform over ONE period, from the agency's dashboard: ad spend, impressions, link clicks, leads, cost per lead, appointments, shows, closed deals, revenue where it is tracked, booking, show and close rates, the CRM funnel, the campaigns with the most spend, notable changes, unusual days, and what the data cannot support. Each headline figure comes with its change against the previous period of the same length. Call it once per platform you need, and again with another period to compare periods.",
      parameters: {
        type: "object",
        properties: {
          platform: {
            type: "string",
            enum: platformList,
            description: "The ad platform.",
          },
          period: {
            type: "string",
            description: `One of ${ASK_PERIODS.join(", ")} — the last N complete days end yesterday, this_month is the month so far, last_month is the whole previous calendar month — or a calendar month written YYYY-MM, such as 2026-10.`,
          },
        },
        required: ["platform", "period"],
        additionalProperties: false,
      },
    },
    {
      name: TOOL_PACING,
      description:
        "Get this month's budget pacing for ONE ad platform: the agreed monthly budget, the spend so far, where spending is projected to finish, how far over or under budget that is, and the daily spend that would land on budget.",
      parameters: {
        type: "object",
        properties: {
          platform: {
            type: "string",
            enum: platformList,
            description: "The ad platform.",
          },
        },
        required: ["platform"],
        additionalProperties: false,
      },
    },
  ];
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

const PerformanceInput = z.object({ platform: z.string(), period: z.string() }).strict();
const PacingInput = z.object({ platform: z.string() }).strict();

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
    if (name === TOOL_PERFORMANCE) return await performance(input, ctx);
    if (name === TOOL_PACING) return await pacing(input, ctx);
    return errorResult(`There is no tool called ${name}.`);
  } catch (err) {
    console.error(`[ask] ${name} failed:`, err);
    return errorResult(
      "Those figures could not be loaded just now. Answer with what you already have, or say the figures are unavailable.",
    );
  }
}

async function performance(input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const parsed = PerformanceInput.safeParse(input);
  if (!parsed.success) return errorResult("Give a platform and a period.");
  const platform = platformOf(parsed.data.platform, ctx);
  if (!platform) {
    return errorResult(
      `This client has no live ${parsed.data.platform} account. Connected: ${connectedList(ctx)}.`,
    );
  }
  const period = resolveAskPeriod(parsed.data.period, ctx.client.timezone, ctx.now);
  if (!period) {
    return errorResult(
      `"${parsed.data.period}" is not a period available here. Use one of ${ASK_PERIODS.join(", ")}, or a past or current month written YYYY-MM.`,
    );
  }

  /*
   * 🔴 `sections: new Set()` — only what the brief reads. Every skippable
   * section (heatmaps, speed-to-lead, lead aging, uncalled leads, duplicates)
   * is skipped: they are queries the brief never uses, and several return lead
   * names and phone numbers.
   */
  const [data, extent] = await Promise.all([
    loadDashboard(
      ctx.client,
      { startKey: period.startKey, endKey: period.endKey, sections: new Set() },
      platform,
    ),
    // `undefined` when it cannot be read: then nothing is claimed either way.
    getAdDataExtent(ctx.client.id, platform).catch(() => undefined),
  ]);
  const name = PLATFORM_LABEL[platform];
  const noData = extent === null || (extent !== undefined && period.endKey < extent.firstKey);
  const partlyHeld = !noData && extent !== undefined && extent !== null && period.startKey < extent.firstKey;
  /*
   * The period is covered, but the equal stretch before it — what every
   * change and headline is measured against — is not: its missing days would
   * count as nothing spent, so "+100%" would be an artefact of the sync.
   */
  const comparisonUnheld =
    !noData &&
    !partlyHeld &&
    !!extent &&
    !period.includesToday &&
    shiftDateKey(period.startKey, -period.days) < extent.firstKey;

  /*
   * No comparison at all — no changes, no period-over-period headlines — when
   * it could only mislead: on the 1st, when the month so far is today alone
   * (the dashboard hides "This month" that day for the same reason), and when
   * the stretch before the period was never synced. Left out, rather than
   * only warned about, so a quoted change is a flagged figure.
   */
  const dropComparison = period.includesToday || comparisonUnheld;
  const brief = dropComparison
    ? buildBrief({ ...data, deltas: {} as typeof data.deltas }, [])
    : buildBrief(data, buildInsights(data));

  /*
   * What the brief cannot know about the question being asked, put first
   * among its hard constraints.
   */
  const notes: string[] = [];
  if (noData) {
    // The dashboard's out-of-range case: zeros that mean "not held", not "spent nothing".
    notes.push(
      `NO ${name.toUpperCase()} AD DATA IS HELD FOR THIS PERIOD${
        extent ? ` — the dashboard holds ${name} figures from ${rangeLabel(extent.firstKey, extent.firstKey)} onward` : ""
      }. Every advertising figure above reads as zero because nothing was recorded, NOT because nothing was spent. Say the data does not go back that far; never report zero spend or zero leads for this period.`,
    );
  } else if (partlyHeld && extent) {
    notes.push(
      `${name} figures are held only from ${rangeLabel(extent.firstKey, extent.firstKey)}, after this period starts, so its advertising totals cover only part of it. Say so if you quote them.`,
    );
  } else if (comparisonUnheld && extent) {
    notes.push(
      `No change against the ${period.days} days before this period is given: those days start before ${name} figures are held (from ${rangeLabel(extent.firstKey, extent.firstKey)}), so a comparison would be against days with nothing recorded. Do not compare with the previous period.`,
    );
  }
  if (period.includesToday) {
    notes.push(
      "This period is today only, and today is still in progress: its figures are partial. Do not compare it with the day before as if it were complete.",
    );
  }
  if (platform === "meta" && ctx.client.paidLeadFilter === "all" && ctx.platforms.length > 1) {
    notes.push(
      "Meta's lead count here is EVERY lead in the CRM, because this client counts all of its leads as Meta's — so it includes leads that came from its other ad platforms. Never set it beside another platform's leads as if they were separate, and never add them together.",
    );
  }
  brief.caveats.unshift(...notes);

  const text = [
    `PLATFORM: ${name}`,
    `PERIOD: ${period.name} — ${period.label}, ${period.days} day${period.days === 1 ? "" : "s"}.${
      dropComparison
        ? ""
        : ` Changes compare with the ${period.days === 1 ? "day" : `${period.days} days`} before it.`
    }`,
    "",
    renderBrief(brief),
  ].join("\n");

  let figures: AllowedFigure[] = [
    ...brief.allowed,
    ...figuresInText(text, { prefix: name }),
    { value: period.days, kind: "count", label: "days in the period" },
  ];
  /*
   * With no ad data held, the brief's $0 spend means "not recorded". Taking
   * money zeros off the list makes an answer that says "$0 spent" a flagged
   * figure, not merely a disobeyed instruction. Money only: the CRM's counts
   * can genuinely be zero for the same period ("0 closed deals").
   */
  if (noData) figures = figures.filter((f) => !isZeroMoney(f));

  return {
    text,
    figures,
    noAdData: noData,
    source: {
      platform,
      platformLabel: PLATFORM_LABEL[platform],
      period: period.id,
      label: period.label,
    },
    isError: false,
  };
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
    lines.push("No budget is set for this month. Say a budget needs to be set on the dashboard.");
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
    on_pace: "on pace (spend through yesterday is within 10% of an even daily share of the budget for those days)",
    under: "underspending",
    over: "overspending",
  };
  if (verdict[p.status]) lines.push(`Verdict: ${verdict[p.status]}`);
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
  const text = renderPacing(p, platform);
  return {
    text,
    figures: figuresInText(text, { prefix: `${PLATFORM_LABEL[platform]} pacing` }),
    source: {
      platform,
      platformLabel: PLATFORM_LABEL[platform],
      period: "pacing",
      label: `${monthLabel(p.monthKey)} budget`,
    },
    isError: false,
  };
}
