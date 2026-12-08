import type { MonthPacing } from "@/lib/budgets";
import { monthLabel } from "@/lib/commentary/model";
import { AD_PLATFORMS, PLATFORM_LABEL, type AdPlatform } from "@/lib/platforms";
import type { AlertTarget } from "./compose";

/**
 * Deciding when a budget drift is worth interrupting someone for.
 *
 * The dashboard panel is passive: it is right whenever somebody looks at it,
 * and an agency running a dozen accounts does not look at twelve dashboards
 * every morning. An underspend is only fixable while the month still has days
 * in it, so the value of this alert decays to nothing as the month closes —
 * which is why the guards below are mostly about NOT sending.
 *
 * ── 🔴 The four ways an alert like this destroys its own channel ──────
 *
 * **1 · Alerting too late to matter.** "Projected to underspend by £1,200" on
 * the 30th is a post-mortem wearing an alarm's clothing. `MIN_DAYS_TO_ACT`
 * stops it: with fewer days left than that, there is no move left to make and
 * the message is pure noise.
 *
 * **2 · Alerting on the same thing every day.** A client 20% underspent on the
 * 8th is still 20% underspent on the 9th. Repeating it daily is how a channel
 * gets muted, and a muted channel loses the lead alerts too.
 * `COOLDOWN_DAYS` holds a repeat of the SAME verdict on the SAME platform —
 * see `PacingAlertLog` for why the platform is part of it.
 *
 * **3 · Sitting silent through a reversal.** The mirror of the above, and the
 * expensive one: a client that was underspending and is now overspending has a
 * genuinely new problem, and a naive time-based cooldown would swallow it for a
 * week. The recorded STATUS is compared, not just the clock — a change of
 * direction always sends.
 *
 * **4 · Crying underspend over a broken sync.** Pacing divides RECORDED spend
 * by the agreed budget, so a pipe that cannot be reached records nothing and
 * looks exactly like an account that stopped delivering. Waking someone at 9am
 * to tell them a client is underspending, when the truth is that we could not
 * read Meta, is the worst message this feature could send: it is confident, it
 * is actionable, and acting on it means raising budgets on an account that was
 * already spending. `spendTrusted` gates the whole thing.
 *
 * **5 · Firing at the edge of the dashboard's own tolerance.** Pacing calls
 * anything outside ±10% off-pace, which is the right band for a panel someone
 * is deliberately reading. Pushing at that threshold would ping on ordinary
 * delivery lumpiness, so the alert needs a wider one — `ALERT_THRESHOLD`.
 * Between the two lies a deliberate buffer: visible on the dashboard, silent in
 * the channel.
 *
 * Pure and clock-free: every temporal fact arrives as an argument.
 */

/** Days that must remain in the month for an alert to still be actionable. */
export const MIN_DAYS_TO_ACT = 5;

/** Days before the SAME verdict is repeated. */
export const COOLDOWN_DAYS = 7;

/**
 * How far off budget the projection must be to push.
 *
 * Wider than `PACE_TOLERANCE` (0.1) on purpose — see reason 4 above. A drift
 * between the two shows on the dashboard and stays out of the channel.
 */
export const ALERT_THRESHOLD = 0.2;

export type PacingAlertKind =
  /** Projected to finish materially under the agreed budget. */
  | "under"
  /** Projected to finish materially over it. */
  | "over"
  /** The whole budget is already spent with days still to run. */
  | "exhausted";

export type PacingSkipReason =
  | "disabled"
  | "no_destination"
  /** The spend behind the verdict cannot be trusted — see reason 4. */
  | "data_untrusted"
  | "no_budget"
  | "on_pace"
  | "too_early"
  | "too_late"
  | "within_threshold"
  | "cooldown";

export interface PacingAlertDecision {
  send: boolean;
  kind: PacingAlertKind | null;
  reason: PacingSkipReason | null;
}

export interface PacingAlertState {
  /** When the last pacing alert about this platform's budget went out. */
  at: Date | null;
  /** What that alert said — compared, so a reversal is never suppressed. */
  status: string | null;
}

export function decidePacingAlert(opts: {
  pacing: MonthPacing;
  alertsEnabled: boolean;
  hasDestination: boolean;
  last: PacingAlertState;
  now: Date;
}): PacingAlertDecision {
  const { pacing, last, now } = opts;
  const skip = (reason: PacingSkipReason): PacingAlertDecision => ({
    send: false,
    kind: null,
    reason,
  });

  if (!opts.alertsEnabled) return skip("disabled");
  if (!opts.hasDestination) return skip("no_destination");

  /*
   * Before any figure is looked at. A verdict computed from spend we could not
   * fetch is not a weaker signal, it is a wrong one pointing the opposite way.
   */
  if (!pacing.spendTrusted) return skip("data_untrusted");

  // Nothing to pace against, and "no budget set" is a settings task rather than
  // an operational alarm — it belongs on the dashboard, not in a channel.
  if (pacing.budget === null) return skip("no_budget");
  if (pacing.status === "no_budget") return skip("no_budget");
  if (pacing.status === "too_early") return skip("too_early");

  /*
   * The budget spent with days still to run is urgent regardless of the
   * projection, and is checked BEFORE the on-pace test: a client can be inside
   * the pace band on the day the money runs out, and "on pace" is not the thing
   * to say about an account that is about to stop delivering.
   */
  const exhausted =
    pacing.remainingBudget === 0 && pacing.daysRemaining > 0 && pacing.spendToDate > 0;

  if (!exhausted && pacing.status === "on_pace") return skip("on_pace");

  // Too late to act on. Deliberately after the exhausted check — money already
  // gone is worth saying on any day of the month, because the account has
  // stopped spending whether or not there is time to change it.
  if (!exhausted && pacing.daysRemaining < MIN_DAYS_TO_ACT) return skip("too_late");

  if (!exhausted) {
    const variance = pacing.projectedVariance;
    // No projection means no claim to make.
    if (variance === null || pacing.budget === 0) return skip("within_threshold");
    if (Math.abs(variance) / pacing.budget < ALERT_THRESHOLD) {
      return skip("within_threshold");
    }
  }

  const kind: PacingAlertKind = exhausted
    ? "exhausted"
    : pacing.status === "over"
      ? "over"
      : "under";

  /*
   * Cooldown, but only for a REPEAT of the same verdict. A change of direction
   * — or a drift that has become an exhausted budget — always gets through.
   */
  if (last.status === kind && last.at) {
    const days = (now.getTime() - last.at.getTime()) / 86_400_000;
    if (days < COOLDOWN_DAYS) return skip("cooldown");
  }

  return { send: true, kind, reason: null };
}

/* ------------------------------------------------------------------ *
 * What was last said, per platform
 * ------------------------------------------------------------------ */

/**
 * The last alert about each platform's budget, and when it went out.
 *
 * 🔴 Kept per PLATFORM, not per client. Meta, Google and TikTok each have
 * their own budget and their own verdict. With one slot for the whole client,
 * a client underspending on Meta while overspending on Google flip-flopped:
 * Meta "under" was recorded and sent; on the next run Google's "over" differed
 * from it, read as a reversal and was sent; on the run after, Meta's "under"
 * differed from THAT and was sent again — a message on every run of the
 * 3-hourly schedule instead of one a week. A verdict is now compared only with
 * what was last said about the same platform.
 *
 * Stored as JSON in `clients.last_pacing_alert_status`, keyed by platform:
 * `{"meta":{"kind":"under","at":"2026-12-04T15:23:00.000Z","month":"2026-12"}}`.
 *
 * ⚠️ Rolling back to code from before this log sends each recently alerted
 * client's last pacing message once more, because that code compares the
 * column with a bare verdict. To avoid it, turn each log back into its newest
 * verdict first, then roll back:
 *
 *   UPDATE clients SET last_pacing_alert_status = (
 *     SELECT e.value->>'kind' FROM jsonb_each(last_pacing_alert_status::jsonb) AS e
 *     ORDER BY (e.value->>'at')::timestamptz DESC LIMIT 1)
 *   WHERE last_pacing_alert_status LIKE '{%';
 */
export type PacingAlertLog = Partial<Record<AdPlatform, PacingAlertEntry>>;

export interface PacingAlertEntry {
  kind: PacingAlertKind;
  at: Date;
  /**
   * The month the alert was about ("2026-11"). A cooldown never carries into
   * the next month: a new month's budget running out is a new fact, and last
   * month's "budget spent" held this month's back for days. Absent on entries
   * written before it was recorded, which then fall back to the clock alone.
   */
  month?: string;
}

const KINDS: readonly PacingAlertKind[] = ["under", "over", "exhausted"];

function isKind(value: unknown): value is PacingAlertKind {
  return typeof value === "string" && (KINDS as readonly string[]).includes(value);
}

/**
 * Reads the stored log.
 *
 * Two shapes. The current one is the JSON above. The old one is a bare
 * verdict ("under"), with its time in `last_pacing_alert_at`, written before
 * the platform was recorded — so which platform it was about is unknown, and
 * it is applied to all of them. That costs at most one message about a
 * platform in the other direction, and stops the first run after the change
 * from repeating yesterday's message.
 *
 * Anything unreadable reads as "nothing said yet": the worst it can cost is
 * one message earlier than the cooldown would have allowed.
 */
export function readPacingAlertLog(
  status: string | null,
  at: Date | null,
): PacingAlertLog {
  if (!status) return {};
  const value = status.trim();

  if (isKind(value)) {
    if (!at) return {};
    const log: PacingAlertLog = {};
    for (const platform of AD_PLATFORMS) log[platform] = { kind: value, at };
    return log;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

  const log: PacingAlertLog = {};
  for (const platform of AD_PLATFORMS) {
    const entry = (parsed as Record<string, unknown>)[platform];
    if (!entry || typeof entry !== "object") continue;
    const { kind, at: when, month } = entry as {
      kind?: unknown;
      at?: unknown;
      month?: unknown;
    };
    if (!isKind(kind) || typeof when !== "string") continue;
    const date = new Date(when);
    if (Number.isNaN(date.getTime())) continue;
    log[platform] =
      typeof month === "string" && /^\d{4}-\d{2}$/.test(month)
        ? { kind, at: date, month }
        : { kind, at: date };
  }
  return log;
}

/** The stored form of the log — see `PacingAlertLog`. */
export function writePacingAlertLog(log: PacingAlertLog): string {
  const out: Record<string, { kind: PacingAlertKind; at: string; month?: string }> = {};
  for (const platform of AD_PLATFORMS) {
    const entry = log[platform];
    if (!entry) continue;
    out[platform] = entry.month
      ? { kind: entry.kind, at: entry.at.toISOString(), month: entry.month }
      : { kind: entry.kind, at: entry.at.toISOString() };
  }
  return JSON.stringify(out);
}

/**
 * What `decidePacingAlert` compares against, for one platform in the month
 * being paced. An alert about another month is not a repeat of anything said
 * about this one, so it reads as nothing said yet.
 */
export function lastAlertFor(
  log: PacingAlertLog,
  platform: AdPlatform,
  monthKey?: string,
): PacingAlertState {
  const entry = log[platform];
  if (!entry) return { at: null, status: null };
  if (monthKey && entry.month && entry.month !== monthKey) return { at: null, status: null };
  return { at: entry.at, status: entry.kind };
}

/**
 * The log once a message about `items` has gone out at `now`.
 *
 * Platforms the message did not mention keep their entries: a platform whose
 * figures could not be read this run must not lose its cooldown because of it.
 */
export function recordPacingAlerts(
  log: PacingAlertLog,
  items: ReadonlyArray<{ platform: AdPlatform; kind: PacingAlertKind; month?: string }>,
  now: Date,
): PacingAlertLog {
  const next: PacingAlertLog = { ...log };
  for (const item of items) {
    next[item.platform] = item.month
      ? { kind: item.kind, at: now, month: item.month }
      : { kind: item.kind, at: now };
  }
  return next;
}

/* ------------------------------------------------------------------ *
 * The message
 * ------------------------------------------------------------------ */

function money(n: number | null, currency: string): string {
  if (n === null || !Number.isFinite(n)) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  }).format(n);
}

/** One platform with something to say. */
export interface PacingAlertItem {
  platform: AdPlatform;
  kind: PacingAlertKind;
  pacing: MonthPacing;
}

export interface PacingAlertContext {
  clientName: string;
  /** Absolute dashboard URL, or null when no base URL is configured. */
  dashboardUrl: string | null;
}

/** The verdict, naming the platform — "Underspending on Meta". */
function verdictFor(item: PacingAlertItem): string {
  const name = PLATFORM_LABEL[item.platform];
  if (item.kind === "exhausted") {
    return `${name} budget spent with ${item.pacing.daysRemaining} days left`;
  }
  return `${item.kind === "under" ? "Underspending" : "Overspending"} on ${name}`;
}

/**
 * The figures for one platform.
 *
 * Every line carries a number the reader can act on rather than a verdict
 * they have to go and investigate: what is projected, what was agreed, and —
 * the actionable one — what to spend per day for the rest of the month to
 * land on it. Each platform in its own currency.
 */
function figuresFor(item: PacingAlertItem): string[] {
  const { pacing, kind } = item;
  const c = pacing.currency;
  const month = monthLabel(pacing.monthKey);

  if (kind === "exhausted") {
    return [
      `${money(pacing.spendToDate, c)} of a ${money(pacing.budget, c)} budget for ${month}.`,
      "Delivery stops when the account runs dry unless the budget is raised.",
    ];
  }

  const variance = Math.abs(pacing.projectedVariance ?? 0);
  const lines = [
    `${month}: ${money(pacing.spendToDate, c)} spent of ${money(pacing.budget, c)}, projected to finish ${money(pacing.projectedSpend, c)} — ${money(variance, c)} ${kind === "under" ? "under" : "over"}.`,
  ];
  if (pacing.dailyTargetRemaining !== null && pacing.daysRemaining > 0) {
    lines.push(
      `${money(pacing.dailyTargetRemaining, c)}/day over the remaining ${pacing.daysRemaining} days lands on budget.`,
    );
  }
  return lines;
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export interface PacingMessage {
  headline: string;
  /** One per platform. `title` is null when the headline already names it. */
  sections: Array<{ title: string | null; lines: string[] }>;
  link: string | null;
}

/**
 * One message per client, covering every platform with something new to say.
 *
 * Together rather than one message per platform: two budgets adrift on the
 * same client are one conversation with the client's account manager, and two
 * pings at once about the same client read as a duplicate.
 */
export function composePacingMessage(
  items: readonly PacingAlertItem[],
  ctx: PacingAlertContext,
): PacingMessage {
  if (items.length === 0) {
    throw new Error("A pacing message needs at least one platform to report.");
  }
  if (items.length === 1) {
    const [only] = items;
    return {
      headline: `${verdictFor(only)} — ${ctx.clientName}`,
      sections: [{ title: null, lines: figuresFor(only) }],
      link: ctx.dashboardUrl,
    };
  }
  return {
    headline: `Budgets off pace on ${joinNames(items.map((i) => PLATFORM_LABEL[i.platform]))} — ${ctx.clientName}`,
    sections: items.map((i) => ({ title: verdictFor(i), lines: figuresFor(i) })),
    link: ctx.dashboardUrl,
  };
}

/** The message as plain lines, headline first. */
export function composePacingLines(
  items: readonly PacingAlertItem[],
  ctx: PacingAlertContext,
): string[] {
  const m = composePacingMessage(items, ctx);
  return [
    m.headline,
    ...m.sections.flatMap((s) => (s.title ? [s.title, ...s.lines] : s.lines)),
    ...(m.link ? [m.link] : []),
  ];
}

/** The same payload shapes the lead alert uses, so one destination serves both. */
export function composePacingBody(
  target: AlertTarget,
  items: readonly PacingAlertItem[],
  ctx: PacingAlertContext,
): Record<string, unknown> {
  const m = composePacingMessage(items, ctx);
  const bold = (s: string) => (target === "discord" ? `**${s}**` : `*${s}*`);
  const text = [
    bold(m.headline),
    // A blank line before each titled section, so two platforms read as two
    // blocks rather than one run of figures.
    ...m.sections.flatMap((s) => (s.title ? ["", bold(s.title), ...s.lines] : s.lines)),
    ...(m.link ? [m.link] : []),
  ].join("\n");

  if (target === "discord") return { content: text };
  return {
    text: m.headline,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      { type: "context", elements: [{ type: "mrkdwn", text: ctx.clientName }] },
    ],
  };
}
