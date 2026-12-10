import {
  MAX_RANGE_DAYS,
  isValidDateKey,
  monthShape,
  rangeLabel,
  shiftDateKey,
  todayKey,
  trailingMonths,
  trailingWindow,
} from "@/lib/dates";
import { monthLabel } from "@/lib/commentary/model";

/**
 * The periods "Ask about [client]" can fetch figures for.
 *
 * 🔴 The same windows the dashboard shows, built the same way, so a number in
 * an answer is the number a teammate sees when they open the dashboard on that
 * period. "Last 30 days" is the dashboard's 30D preset: thirty COMPLETE days
 * ending yesterday (`trailingWindow`), because today is still filling in.
 *
 * Besides the presets: a calendar month ("2026-10"), one day ("2026-12-03")
 * and any range the date picker could show ("2026-11-03..2026-11-09", at most
 * `MAX_RANGE_DAYS`). Weeks run Monday to Sunday; a week counted any other
 * way is asked for by its dates.
 *
 * Pure — every temporal fact arrives as an argument.
 */

export const ASK_PERIODS = [
  "last_7_days",
  "last_14_days",
  "last_30_days",
  "last_90_days",
  "this_month",
  "last_month",
  "yesterday",
  "today",
  "this_week",
  "last_week",
] as const;

export type AskPeriodPreset = (typeof ASK_PERIODS)[number];

/**
 * How a period behaves when its last day's data is still loading:
 *
 *   · rolling — "the last 7 days": keeps its length and moves back a day;
 *   · so_far  — "this month so far": ends a day sooner;
 *   · fixed   — a finished month, a named day or range: stays as asked, and the
 *               brief says which of its days are not complete yet.
 */
export type AskPeriodKind = "rolling" | "so_far" | "fixed";

export interface AskPeriod {
  /** What was asked for: a preset, a month "2026-10", a day, or "start..end". */
  id: string;
  startKey: string;
  endKey: string;
  /** "4 Nov – 3 Dec 2026". */
  label: string;
  /** Days in the window — said in answers as "the last 30 days". */
  days: number;
  /** In words: "the last 30 days", "this month so far", "October 2026". */
  name: string;
  /** True when the window ends today: today is still filling in, so its figures are partial. */
  includesToday: boolean;
  kind: AskPeriodKind;
}

const NAMES: Record<string, string> = {
  last_7_days: "the last 7 days",
  last_14_days: "the last 14 days",
  last_30_days: "the last 30 days",
  last_90_days: "the last 90 days",
  this_month: "this month so far",
  last_month: "last month",
  yesterday: "yesterday",
  today: "today so far",
  this_week: "this week so far (from Monday)",
  last_week: "last week (Monday to Sunday)",
};

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
/** "2026-11-03..2026-11-09", or with "to" or a dash between the two days. */
const RANGE = /^(\d{4}-\d{2}-\d{2})\s*(?:\.\.|to|–|—|\/)\s*(\d{4}-\d{2}-\d{2})$/i;

/** The rolling periods, by their length in days. */
const ROLLING: Record<string, number> = {
  last_7_days: 7,
  last_14_days: 14,
  last_30_days: 30,
  last_90_days: 90,
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function daysBetween(startKey: string, endKey: string): number {
  const [sy, sm, sd] = startKey.split("-").map(Number);
  const [ey, em, ed] = endKey.split("-").map(Number);
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000) + 1;
}

/** 0 = Sunday … 6 = Saturday, read from the key itself — no timezone involved. */
function weekdayOf(dateKey: string): number {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** The Monday on or before a day. */
function mondayOf(dateKey: string): string {
  return shiftDateKey(dateKey, -((weekdayOf(dateKey) + 6) % 7));
}

/** "Tuesday 9 Dec 2026". */
export function dayName(dateKey: string): string {
  return `${WEEKDAYS[weekdayOf(dateKey)]} ${rangeLabel(dateKey, dateKey)}`;
}

function nameOf(id: string, startKey: string, endKey: string, today: string): string {
  if (NAMES[id]) return NAMES[id];
  if (MONTH.test(id)) return today.startsWith(id) ? `${monthLabel(id)} so far` : monthLabel(id);
  if (startKey === endKey) return dayName(startKey);
  return `${dayName(startKey)} to ${dayName(endKey)}`;
}

function make(id: string, startKey: string, endKey: string, today: string, kind: AskPeriodKind): AskPeriod {
  return {
    id,
    startKey,
    endKey,
    label: rangeLabel(startKey, endKey),
    days: daysBetween(startKey, endKey),
    name: nameOf(id, startKey, endKey, today),
    includesToday: endKey === today,
    kind,
  };
}

/**
 * From a first day through yesterday — or just today when the first day IS
 * today (the 1st of the month, a Monday), with no complete day yet.
 */
function soFar(id: string, start: string, today: string): AskPeriod {
  const yesterday = shiftDateKey(today, -1);
  return make(id, start, yesterday >= start ? yesterday : today, today, "so_far");
}

/**
 * A period by name, or null when it is not one this can answer for.
 *
 * A month still running is the month so far; one that has not started is
 * refused rather than answered with nothing. A day or range is refused when
 * it reaches past today, runs backwards, or is longer than the date picker
 * allows.
 */
export function resolveAskPeriod(period: string, tz: string, now: Date): AskPeriod | null {
  const value = period.trim();
  const today = todayKey(tz, now);
  if (value in ROLLING) {
    const w = trailingWindow(ROLLING[value], tz, now);
    return make(value, w.startKey, w.endKey, today, "rolling");
  }

  const thisMonth = today.slice(0, 7);
  switch (value) {
    case "this_month":
      return soFar(value, `${thisMonth}-01`, today);
    case "last_month": {
      const w = trailingMonths(2, tz, now)[1];
      return make(value, w.startKey, w.endKey, today, "fixed");
    }
    case "yesterday": {
      const y = shiftDateKey(today, -1);
      return make(value, y, y, today, "fixed");
    }
    case "today":
      return make(value, today, today, today, "fixed");
    case "this_week":
      return soFar(value, mondayOf(today), today);
    case "last_week": {
      const monday = shiftDateKey(mondayOf(today), -7);
      return make(value, monday, shiftDateKey(monday, 6), today, "fixed");
    }
  }

  if (MONTH.test(value)) {
    if (value > thisMonth) return null;
    if (value === thisMonth) return soFar(value, `${value}-01`, today);
    const w = monthShape(value, tz, now);
    return make(value, w.startKey, w.endKey, today, "fixed");
  }

  if (isValidDateKey(value)) {
    return value > today ? null : make(value, value, value, today, "fixed");
  }

  const range = RANGE.exec(value);
  if (range) {
    const [, startKey, endKey] = range;
    if (!isValidDateKey(startKey) || !isValidDateKey(endKey)) return null;
    if (startKey > endKey || endKey > today) return null;
    if (daysBetween(startKey, endKey) > MAX_RANGE_DAYS) return null;
    // One spelling per range, so the same dates asked twice are one lookup.
    return make(`${startKey}..${endKey}`, startKey, endKey, today, "fixed");
  }

  return null;
}

/** Why a period was refused, in a sentence the model can act on. */
export function periodRefusal(period: string, tz: string, now: Date): string {
  const today = todayKey(tz, now);
  const value = period.trim();
  const range = RANGE.exec(value);
  const days = range ? [range[1], range[2]] : isValidDateKey(value) ? [value] : [];
  if (days.some((d) => d > today)) {
    return `"${value}" reaches past today (${rangeLabel(today, today)}): there are no figures for days that have not happened.`;
  }
  if (range && range[1] > range[2]) return `"${value}" ends before it starts: write the earlier day first.`;
  if (range && isValidDateKey(range[1]) && isValidDateKey(range[2])) {
    return `"${value}" is longer than ${MAX_RANGE_DAYS} days, the longest period the dashboard shows. Ask for a shorter one, or for each month.`;
  }
  if (MONTH.test(value)) return `"${value}" has not started yet.`;
  return `"${value}" is not a period available here. Use one of ${ASK_PERIODS.join(", ")}; a month written YYYY-MM; a day written YYYY-MM-DD; or a range written YYYY-MM-DD..YYYY-MM-DD.`;
}

/**
 * The same period ending at an earlier day, while its last day's data is still
 * loading: a rolling period keeps its length and moves back; a period so far
 * ends sooner. Null for a fixed period — a finished month, a named day or a
 * range is that or nothing — and when nothing would be left.
 */
export function endPeriodAt(p: AskPeriod, endKey: string, today: string): AskPeriod | null {
  if (endKey >= p.endKey) return p;
  if (p.kind === "rolling") {
    const back = daysBetween(endKey, p.endKey) - 1;
    return make(p.id, shiftDateKey(p.startKey, -back), endKey, today, "rolling");
  }
  if (p.kind === "so_far" && endKey >= p.startKey) return make(p.id, p.startKey, endKey, today, "so_far");
  return null;
}
