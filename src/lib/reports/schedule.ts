import { TZDate } from "@date-fns/tz";
import { endOfMonth, format, startOfMonth, subDays, subMonths } from "date-fns";
import { rangeLabel, shiftDateKey } from "@/lib/dates";

/**
 * Which report period, if any, is due to be emailed.
 *
 * Pure. No database, no clock of its own — `now` is always passed in, so every
 * boundary case below is a test rather than a thing you wait a month to observe.
 * Safe in the browser too: the schedule panel runs the same functions to say
 * when the next email goes, so the panel and the cron cannot disagree.
 *
 * ── 🔴 Only COMPLETE periods are ever sent ────────────────────────────
 *
 * A weekly report emailed on Wednesday covering "this week so far" is a report
 * of three days wearing a week's label, and next week's will silently disagree
 * with it. So the period is always the last one that has fully ENDED in the
 * client's timezone. On Monday morning that is last week; on the 1st it is last
 * month.
 *
 * ── 🔴 Each period has ONE send time ──────────────────────────────────
 *
 * The day after it ends, at the send hour on the client's clock: Monday for a
 * week, the 1st for a month (`sendTime`). The first version only asked "is it
 * past the send hour TODAY?", on any day — so a schedule switched on during a
 * Tuesday afternoon (Dec 2026) emailed last week's report at the next cron run,
 * a day and four hours after the Monday 09:00 it promised.
 *
 * ── 🔴 Switching a schedule on starts it from the NEXT send time ───────
 *
 * The other half of that same email. A period whose send time had already
 * passed when the schedule was switched on is not owed to anybody: the first
 * automatic email is the next send time after the switch (`startPointer`).
 * "Send now" is there for a report wanted straight away.
 *
 * ── 🔴 A missed run sends ONE report, not a backlog ───────────────────
 *
 * If the cron is down for three weeks, the obvious behaviour — send every period
 * that was missed — puts three emails in a client's inbox at once, two of them
 * describing periods nobody can act on any more. The recent one is the only one
 * with any value, and the two stale ones actively devalue it.
 *
 * So a missed run sends the most recent complete period and reports the rest as
 * SKIPPED, by name, so the gap is visible rather than silently papered over.
 * That is the same rule the Meta sync follows for its trailing re-pull, and the
 * same reason: a catch-up that pretends nothing was missed is worse than a gap
 * you can see.
 */

export type Cadence = "weekly" | "monthly";

export interface Period {
  startKey: string;
  endKey: string;
  /** Stable identity for deduplication — the end key IS the period's name. */
  key: string;
  label: string;
}

export type DueVerdict =
  | { due: false; reason: "disabled" | "too_early" | "already_sent" }
  | { due: true; period: Period; skipped: Period[] };

const key = (d: Date) => format(d, "yyyy-MM-dd");

/*
 * Labels for periods built from date keys, with no `Date` anywhere — the same
 * text date-fns prints for "MMMM yyyy" and "d MMM – d MMM yyyy". The earlier
 * version formatted `Date.UTC(y, m, 1)`, midnight UTC, which on any machine
 * west of Greenwich is the last day of the PREVIOUS month: harmless on a UTC
 * server, wrong in a browser in Chicago, and the panel now runs these there.
 */
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;
const MON = MONTHS.map((m) => m.slice(0, 3));

function parts(dateKey: string) {
  const [y, m, d] = dateKey.split("-").map(Number);
  return { y, m, d };
}

function weekPeriod(startKey: string, endKey: string): Period {
  const s = parts(startKey);
  const e = parts(endKey);
  return {
    startKey,
    endKey,
    key: endKey,
    label: `${s.d} ${MON[s.m - 1]} – ${e.d} ${MON[e.m - 1]} ${e.y}`,
  };
}

/** Calendar month `m` (1–12) of year `y`. Days-in-month read in UTC: no zone. */
function monthPeriod(y: number, m: number): Period {
  const mm = String(m).padStart(2, "0");
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const startKey = `${y}-${mm}-01`;
  const endKey = `${y}-${mm}-${String(last).padStart(2, "0")}`;
  return { startKey, endKey, key: endKey, label: `${MONTHS[m - 1]} ${y}` };
}

/**
 * The last complete period before `now`, in the client's timezone.
 *
 * Weeks run Monday–Sunday. Not a preference: a business reads "last week" as
 * the working week just finished, and a Sunday–Saturday week splits every
 * weekend across two reports, which makes weekend-versus-weekday comparisons —
 * which §6.18 shows are real — impossible to read.
 */
export function lastCompletePeriod(
  cadence: Cadence,
  tz: string,
  now: Date,
): Period {
  const local = new TZDate(now, tz);

  if (cadence === "monthly") {
    const anchor = subMonths(local, 1);
    const start = startOfMonth(anchor);
    const end = endOfMonth(anchor);
    return {
      startKey: key(start),
      endKey: key(end),
      key: key(end),
      label: format(start, "MMMM yyyy"),
    };
  }

  /*
   * Back up to the most recent Sunday that has already passed, then take the
   * seven days ending there. Computed from the ISO weekday rather than
   * `startOfWeek`, whose first day is locale-dependent — on a machine set to
   * en-US it is Sunday, and the report would silently shift by a day depending
   * on where the server happened to be provisioned.
   */
  const isoDow = ((local.getDay() + 6) % 7) + 1; // 1 = Monday … 7 = Sunday
  const lastSunday = subDays(local, isoDow);
  const start = subDays(lastSunday, 6);
  return {
    startKey: key(start),
    endKey: key(lastSunday),
    key: key(lastSunday),
    label: `${format(start, "d MMM")} – ${format(lastSunday, "d MMM yyyy")}`,
  };
}

/**
 * The period immediately before this one.
 *
 * 🔴 Pure string arithmetic on date keys, with no `Date` anywhere.
 *
 * The first version walked backwards by converting each period's start key to a
 * UTC instant and subtracting a day, then re-deriving the period from it. In any
 * negative-offset timezone that instant reads as the PREVIOUS local day, so the
 * walk jumped two weeks at a time and a three-week gap named the wrong periods
 * as missed. A date key already denotes a calendar date; taking it back through
 * a timezone can only lose information.
 */
export function previousPeriod(cadence: Cadence, period: Period): Period {
  if (cadence === "monthly") {
    const { y, m } = parts(period.startKey);
    return m === 1 ? monthPeriod(y - 1, 12) : monthPeriod(y, m - 1);
  }
  const endKey = shiftDateKey(period.startKey, -1);
  return weekPeriod(shiftDateKey(endKey, -6), endKey);
}

/** The period immediately after this one. The same key arithmetic, forwards. */
export function nextPeriod(cadence: Cadence, period: Period): Period {
  if (cadence === "monthly") {
    const { y, m } = parts(period.startKey);
    return m === 12 ? monthPeriod(y + 1, 1) : monthPeriod(y, m + 1);
  }
  const startKey = shiftDateKey(period.endKey, 1);
  return weekPeriod(startKey, shiftDateKey(startKey, 6));
}

/**
 * The moment a period's email is due: the day after the period ends — Monday
 * for a week, the 1st for a month — at `sendHour` on the CLIENT's clock.
 *
 * Built from the date key in the client's zone, so a clock change between the
 * period and its send day (US DST moves on a Sunday) cannot shift it by an
 * hour: 09:00 in Chicago is 15:00Z in winter and 14:00Z in summer.
 */
export function sendTime(period: Period, tz: string, sendHour: number): Date {
  const { y, m, d } = parts(shiftDateKey(period.endKey, 1));
  return new Date(new TZDate(y, m - 1, d, sendHour, 0, tz).getTime());
}

/**
 * When a period's email may go, as seen from `now`.
 *
 * Its send time, through the rest of the send day. Once the client's date has
 * moved past the send day — a run missed, or a send that failed and is being
 * retried — the send hour of the CURRENT day: late, but never at 03:00 because
 * that is when the provider came back. The first version of the send-time rule
 * dropped this and retried a failed Monday report every hour through the night.
 */
export function dueAt(period: Period, tz: string, sendHour: number, now: Date): Date {
  const slot = sendTime(period, tz, sendHour);
  if (now.getTime() < slot.getTime()) return slot;
  const today = key(new TZDate(now, tz));
  if (today <= shiftDateKey(period.endKey, 1)) return slot;
  const { y, m, d } = parts(today);
  return new Date(new TZDate(y, m - 1, d, sendHour, 0, tz).getTime());
}

/**
 * Every complete period between the one last sent and the current one.
 *
 * 🔴 Returns EMPTY when nothing was ever sent. A client onboarded last week has
 * not "missed" fifty-one reports, and saying so would turn every first send into
 * an apology for an outage that never happened.
 *
 * Bounded at 12 otherwise — a schedule that has not run for a year is a
 * configuration that was abandoned, and walking further back builds a list
 * nobody is going to be sent.
 */
export function periodsSince(
  cadence: Cadence,
  tz: string,
  now: Date,
  lastSentKey: string | null,
): Period[] {
  if (!lastSentKey) return [];

  const out: Period[] = [];
  let p = lastCompletePeriod(cadence, tz, now);
  for (let i = 0; i < 12 && p.key > lastSentKey; i++) {
    out.push(p);
    p = previousPeriod(cadence, p);
  }
  return out.reverse();
}

/**
 * Is a send due right now?
 *
 * On the schedule (`mode` "schedule", what the cron asks), a period is due once
 * its send time has passed and the schedule is not already done with it —
 * after the send day, from the send hour of each later day (`dueAt`).
 *
 * The time test is `now >= sendTime`, not "is it the send hour": a cron that
 * fires hourly can miss a specific hour — a run at 08:59 and the next at 10:01
 * never sees 9 — and the free schedulers this runs on miss far more than that.
 * Missing a whole week's report to a scheduling coincidence is a much worse
 * failure than sending it late, so a period whose send time has passed stays
 * due — on Tuesday morning too — until it goes.
 *
 * `lastSentKey` is the schedule's pointer: the last period it is done with —
 * sent, or passed over because the schedule was switched on after that
 * period's send time (`startPointer`). Either way, not sent again.
 *
 * `mode` "manual" is "Send now": the last complete period, straight away,
 * whatever the hour and wherever the pointer stands. It is still sent at most
 * once — the claim on `report_sends` decides that, not this function.
 */
export function isDue(
  opts: {
    enabled: boolean;
    cadence: Cadence;
    timezone: string;
    /** Local hour, 0–23, at which the report should go out. */
    sendHour: number;
    /** The schedule's pointer, `last_sent_period` (see above), or null. */
    lastSentKey: string | null;
  },
  now: Date,
  mode: "schedule" | "manual" = "schedule",
): DueVerdict {
  if (!opts.enabled) return { due: false, reason: "disabled" };

  const period = lastCompletePeriod(opts.cadence, opts.timezone, now);

  if (mode === "schedule") {
    if (opts.lastSentKey && period.key <= opts.lastSentKey) {
      return { due: false, reason: "already_sent" };
    }
    if (now.getTime() < dueAt(period, opts.timezone, opts.sendHour, now).getTime()) {
      return { due: false, reason: "too_early" };
    }
  }

  /*
   * Everything between the last send and this one, minus the one being sent.
   * Named rather than dropped so the operator can see that three weeks went by
   * without a report — a silent catch-up would hide exactly the outage this
   * product exists to make visible.
   */
  const skipped = periodsSince(
    opts.cadence,
    opts.timezone,
    now,
    opts.lastSentKey,
  ).filter((p) => p.key !== period.key);

  return { due: true, period, skipped };
}

/**
 * The newest period whose send time has already passed at `now`.
 *
 * The last complete period, unless its send time is still ahead — Monday
 * before the send hour, the 1st before it — in which case the one before,
 * whose send time is a week or a month gone.
 */
export function lastPassedPeriod(
  cadence: Cadence,
  tz: string,
  sendHour: number,
  now: Date,
): Period {
  const p = lastCompletePeriod(cadence, tz, now);
  return sendTime(p, tz, sendHour).getTime() <= now.getTime()
    ? p
    : previousPeriod(cadence, p);
}

/**
 * Where the schedule's pointer (`last_sent_period`) stands after a save.
 *
 * 🔴 Switching a schedule ON — or changing how often it sends — starts it at
 * the NEXT send time. Every period whose send time has already passed is
 * marked done, so nothing goes out until the first send time after the switch.
 *
 * This is the rule whose absence produced the Dec 2026 email: switched on
 * during a Tuesday, the schedule found last week "due and never sent" and
 * emailed it at the next cron run, a day after the Monday it was for and at an
 * hour nobody chose. Switched on Monday BEFORE the send hour, last week's send
 * time is still ahead, so it goes out that morning as promised.
 *
 * A cadence change counts because the other cadence's last period was never
 * owed: turning a weekly schedule monthly on the 2nd would otherwise email last
 * month's report at once. So does adding the first recipient (see `live`).
 * Changing only the hour, the other recipients or the link's lifetime moves
 * nothing.
 *
 * The pointer only ever moves forwards. Without a database column of its own —
 * so this needs no migration — "done with" covers both "sent" and "passed over";
 * what was actually SENT is in `report_sends`, which is what the panel shows.
 */
export function startPointer(
  opts: {
    before: {
      enabled: boolean;
      cadence: Cadence;
      lastSentKey: string | null;
      /** Absent means yes. */
      hasRecipients?: boolean;
    } | null;
    after: { enabled: boolean; cadence: Cadence; sendHour: number; hasRecipients?: boolean };
    timezone: string;
  },
  now: Date,
): string | null {
  const { before, after } = opts;
  const current = before?.lastSentKey ?? null;
  /*
   * "On" means able to send: switched on WITH somebody to send to. A schedule
   * saved on with no recipients sends nothing — the cron answers "no
   * recipients" and its pointer stays put — so adding the first address
   * later is the real switch-on, and must not email the weeks that went by
   * meanwhile at whatever hour the next run happens.
   */
  const live = (s: { enabled: boolean; hasRecipients?: boolean }) =>
    s.enabled && s.hasRecipients !== false;
  const starting =
    live(after) && (!before || !live(before) || before.cadence !== after.cadence);
  if (!starting) return current;

  const passed = lastPassedPeriod(after.cadence, opts.timezone, after.sendHour, now).key;
  return current && current > passed ? current : passed;
}

export interface UpcomingSend {
  /** The period the next email will cover. */
  period: Period;
  /** When it is due. In the past only while a due send is waiting for a run. */
  at: Date;
  /** Due already and not yet gone — it leaves on the next cron run. */
  overdue: boolean;
}

/**
 * The next email this schedule sends: the first period past the pointer, and
 * the moment it is due. Assumes the schedule is on — the panel decides what
 * to say when it is not.
 */
export function upcomingSend(
  opts: { cadence: Cadence; timezone: string; sendHour: number; lastSentKey: string | null },
  now: Date,
): UpcomingSend {
  let period = lastCompletePeriod(opts.cadence, opts.timezone, now);
  // Bounded: a pointer is never more than a period or so ahead of the clock.
  for (let i = 0; i < 60 && opts.lastSentKey && period.key <= opts.lastSentKey; i++) {
    period = nextPeriod(opts.cadence, period);
  }
  const at = dueAt(period, opts.timezone, opts.sendHour, now);
  return { period, at, overdue: at.getTime() <= now.getTime() };
}

/**
 * A label for a stored period, from its two dates: "November 2026" when it is
 * one whole calendar month, "23 Nov – 29 Nov 2026" otherwise — the labels the
 * emails carried.
 */
export function periodLabel(startKey: string, endKey: string): string {
  const s = parts(startKey);
  if (s.d === 1) {
    const month = monthPeriod(s.y, s.m);
    if (month.endKey === endKey) return month.label;
  }
  return weekPeriod(startKey, endKey).label;
}

/**
 * A `Period` for a range somebody picked by hand.
 *
 * The scheduled path derives its periods from a cadence, so they are whole
 * weeks or whole months with names like "September 2026". An ad-hoc send has
 * neither — it carries whatever range the operator was looking at — but the
 * email template takes a `Period`, and giving it a second input shape would
 * mean a second template, which is where the "no figures in the email" property
 * would quietly stop holding.
 *
 * `key` is the end date, matching the scheduled periods' rule that the end key
 * IS the period's identity. Nothing deduplicates on it here — ad-hoc sends are
 * deliberately repeatable — but a `Period` whose `key` meant something
 * different from every other `Period` would be a trap for the next reader.
 */
export function adHocPeriod(startKey: string, endKey: string): Period {
  return {
    startKey,
    endKey,
    key: endKey,
    // The same label every other range in the product uses — "Aug 20 – Sep 18,
    // 2026" — rather than two raw ISO dates in a client's subject line.
    label: rangeLabel(startKey, endKey),
  };
}
