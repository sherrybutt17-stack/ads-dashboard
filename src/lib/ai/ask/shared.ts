/**
 * What the Ask page and the Ask API both need, with no dependencies.
 *
 * The page's client component imports from here and nowhere else in
 * `lib/ai/ask`, so neither the SDK nor the database can reach the browser
 * bundle by way of a label.
 */

/** Full answers per client account per month, shared across the agency. */
export const ANSWERS_PER_CLIENT_ACCOUNT = 100;
/** The most full answers one client may take from the shared pool in a month. */
export const MAX_ANSWERS_PER_CLIENT = 300;
/**
 * Questions about one client per day, whatever happened to them. Counts
 * failures, quick answers and "can't answer" too: each one still cost a call.
 */
export const DAILY_ASKS_PER_CLIENT = 40;

/** Longest question accepted, in characters. */
export const MAX_QUESTION_CHARS = 1000;

export type AskTier = "full" | "quick";

export type AskStatus =
  /** A real answer. A full one uses one of the month's answers. */
  | "answered"
  /** The figures we hold cannot answer it — not counted. */
  | "cannot_answer"
  /** It needs one more detail — not counted. */
  | "clarify"
  /** The model declined — not counted. */
  | "refused"
  /** It did not complete — not counted. */
  | "failed";

export interface AskFlag {
  /** As written in the answer, e.g. "$3,120". */
  token: string;
  /** The closest figure we hold, when one is near. */
  nearest: { value: number; label: string } | null;
}

export interface AskSource {
  platform: string;
  /** "Meta", "Google", "TikTok". */
  platformLabel: string;
  /** "last_30_days", "this_month", "2026-10", or "pacing". */
  period: string;
  /** "4 Nov – 3 Dec 2026", or "December 2026 budget". */
  label: string;
}

/** One question and its answer, as the page shows it. */
export interface AskAnswerView {
  id: string;
  threadId: string;
  createdAt: string;
  question: string;
  answer: string;
  status: AskStatus;
  tier: AskTier;
  counted: boolean;
  flagged: AskFlag[];
  sources: AskSource[];
  /** Who asked, when known — "You" for the viewer. */
  askedBy: string | null;
}

/** Where the month's answers stand, for the meter at the top of the page. */
export interface AskAllowanceView {
  /** Full answers the agency has this month. */
  pool: number;
  agencyUsed: number;
  clientUsed: number;
  clientCap: number;
  todayUsed: number;
  dailyCap: number;
  /** The tier the next question would get, or null when today's limit is reached. */
  nextTier: AskTier | null;
  /** ISO time the monthly allowance starts again (00:00 UTC on the 1st). */
  resetsAt: string;
  /** ISO time the daily limit starts again (00:00 UTC). */
  dayResetsAt: string;
}

export const STATUS_NOTE: Record<AskStatus, string | null> = {
  answered: null,
  cannot_answer: "The figures here can't answer this. Not counted.",
  clarify: "Needs one more detail. Not counted.",
  refused: "This one wasn't answered. Not counted.",
  failed: "This didn't go through. Not counted — try again.",
};

/** Questions to start from, when a client has none yet. */
export const STARTER_QUESTIONS = [
  "How did the ads do in the last 7 days?",
  "Why did cost per lead change this month?",
  "Which campaign is bringing the cheapest leads?",
  "Are we on track to spend this month's budget?",
] as const;
