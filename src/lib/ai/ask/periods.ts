import {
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
 * Pure — every temporal fact arrives as an argument.
 */

export const ASK_PERIODS = [
  "last_7_days",
  "last_14_days",
  "last_30_days",
  "last_90_days",
  "this_month",
  "last_month",
] as const;

export type AskPeriodPreset = (typeof ASK_PERIODS)[number];

export interface AskPeriod {
  /** What was asked for: a preset or a month, "2026-10". */
  id: string;
  startKey: string;
  endKey: string;
  /** "4 Nov – 3 Dec 2026". */
  label: string;
  /** Days in the window — said in answers as "the last 30 days". */
  days: number;
  /** In words: "the last 30 days", "this month so far", "October 2026". */
  name: string;
  /**
   * True when the window ends today: today is still filling in, so its
   * figures are partial — which only happens for the month so far on the 1st.
   */
  includesToday: boolean;
}

const NAMES: Record<string, string> = {
  last_7_days: "the last 7 days",
  last_14_days: "the last 14 days",
  last_30_days: "the last 30 days",
  last_90_days: "the last 90 days",
  this_month: "this month so far",
  last_month: "last month",
};

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

function daysBetween(startKey: string, endKey: string): number {
  const [sy, sm, sd] = startKey.split("-").map(Number);
  const [ey, em, ed] = endKey.split("-").map(Number);
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000) + 1;
}

function make(id: string, startKey: string, endKey: string, today: string): AskPeriod {
  // A named month still running is "so far"; one that just ended is not.
  const running = id.length === 7 && today.startsWith(id);
  return {
    id,
    startKey,
    endKey,
    label: rangeLabel(startKey, endKey),
    days: daysBetween(startKey, endKey),
    name: NAMES[id] ?? (running ? `${monthLabel(id)} so far` : monthLabel(id)),
    includesToday: endKey === today,
  };
}

/**
 * The calendar month so far, through yesterday — or just today on the 1st,
 * when there is no complete day yet.
 */
function monthSoFar(id: string, monthKey: string, tz: string, now: Date): AskPeriod {
  const today = todayKey(tz, now);
  const start = `${monthKey}-01`;
  const yesterday = shiftDateKey(today, -1);
  return make(id, start, yesterday >= start ? yesterday : today, today);
}

/**
 * A period by name, or null when it is not one this can answer for.
 *
 * Accepts the presets above and a calendar month ("2026-10"). A month still
 * running is the month so far; one that has not started is refused rather
 * than answered with nothing.
 */
export function resolveAskPeriod(period: string, tz: string, now: Date): AskPeriod | null {
  const value = period.trim();
  const fixed: Record<string, number> = {
    last_7_days: 7,
    last_14_days: 14,
    last_30_days: 30,
    last_90_days: 90,
  };
  const today = todayKey(tz, now);
  if (value in fixed) {
    const w = trailingWindow(fixed[value], tz, now);
    return make(value, w.startKey, w.endKey, today);
  }

  const thisMonth = today.slice(0, 7);
  if (value === "this_month") return monthSoFar(value, thisMonth, tz, now);
  if (value === "last_month") {
    const w = trailingMonths(2, tz, now)[1];
    return make(value, w.startKey, w.endKey, today);
  }

  if (MONTH.test(value)) {
    if (value > thisMonth) return null;
    if (value === thisMonth) return monthSoFar(value, value, tz, now);
    const w = monthShape(value, tz, now);
    return make(value, w.startKey, w.endKey, today);
  }

  return null;
}
