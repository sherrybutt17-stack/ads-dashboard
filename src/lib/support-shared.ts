/**
 * Labels and types for support tickets, shared by server code and the browser.
 * Kept apart from `support.ts`, which imports the database.
 */

export const TICKET_CATEGORIES = ["integrations", "data", "billing", "bug", "feature", "other"] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

export const CATEGORY_LABEL: Record<TicketCategory, string> = {
  integrations: "Connections & integrations",
  data: "Wrong or missing data",
  billing: "Billing",
  bug: "Something is broken",
  feature: "Feature request",
  other: "Other",
};

export const TICKET_PRIORITIES = ["normal", "high", "urgent"] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];

export const PRIORITY_LABEL: Record<TicketPriority, string> = {
  normal: "Normal",
  high: "High",
  urgent: "Urgent",
};

export const TICKET_STATUSES = ["open", "in_progress", "resolved"] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const STATUS_LABEL: Record<TicketStatus, string> = {
  open: "Open",
  in_progress: "In progress",
  resolved: "Resolved",
};

export function categoryLabel(c: string): string {
  return (CATEGORY_LABEL as Record<string, string>)[c] ?? "Other";
}

/** A ticket as the list shows it. Dates are ISO strings so it crosses to the browser. */
export interface TicketSummary {
  id: string;
  number: number;
  subject: string;
  category: string;
  priority: TicketPriority;
  status: TicketStatus;
  agencyName: string;
  clientName: string | null;
  createdByName: string | null;
  createdByEmail: string | null;
  createdAt: string;
  lastMessageAt: string;
  lastMessageFromSupport: boolean;
  messageCount: number;
}

export interface TicketMessageView {
  id: string;
  authorName: string | null;
  /**
   * Null on a platform-team message when the viewer is an agency: who answered
   * is shown by name, and the address never leaves the server (`getTicket`).
   */
  authorEmail: string | null;
  fromSupport: boolean;
  body: string;
  createdAt: string;
}

/**
 * Counts over EVERY ticket the viewer may see, worked out in SQL — not over
 * the newest rows the list happened to load, which would undercount the moment
 * there are more tickets than the list shows (`ticketCounts`).
 */
export interface TicketCounts {
  all: number;
  /** Not resolved: open or in progress. */
  active: number;
  open: number;
  in_progress: number;
  resolved: number;
  /** Not resolved, and the agency spoke last: waiting on the platform team. */
  waiting: number;
}

export const NO_COUNTS: TicketCounts = { all: 0, active: 0, open: 0, in_progress: 0, resolved: 0, waiting: 0 };

/** The inbox loads this many tickets, newest activity first. Counts cover all of them. */
export const TICKET_LIST_LIMIT = 500;

/*
 * ── Dates on the ticket pages ─────────────────────────────────────────
 *
 * 🔴 These pages are client components rendered on the server first, so every
 * date must come out the same on the server and in the browser, or React
 * throws a hydration error. Two things broke that: formatting in "whatever
 * timezone this machine is in" (the server is UTC, a viewer in Karachi is
 * not), and reading the clock during render (the two renders happen at
 * different moments). So dates are formatted in UTC with a fixed locale, and
 * "5m ago" is worked out from a `now` the server page passes down.
 *
 * Built from `formatToParts` rather than `format()`, because how the parts are
 * joined (", " or " at ", which kind of space) has changed between ICU
 * versions, and the server's Node and the viewer's browser don't share one.
 */
const LONG_UTC = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const SHORT_UTC = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });

function parts(format: Intl.DateTimeFormat, iso: string): Partial<Record<Intl.DateTimeFormatPartTypes, string>> | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return Object.fromEntries(format.formatToParts(d).map((p) => [p.type, p.value]));
}

/** "Nov 28, 2026, 15:04 UTC" — the same string on the server and in every browser. */
export function formatUtc(iso: string): string {
  const p = parts(LONG_UTC, iso);
  return p ? `${p.month} ${p.day}, ${p.year}, ${p.hour}:${p.minute} UTC` : "";
}

/** "Nov 28", in UTC. */
function shortDateUtc(iso: string): string {
  const p = parts(SHORT_UTC, iso);
  return p ? `${p.month} ${p.day}` : "";
}

/**
 * "5m ago", measured against `nowIso` — the moment the server rendered the
 * page — never against this machine's clock, so both renders agree.
 */
export function relativeTime(iso: string, nowIso: string): string {
  const mins = Math.floor((Date.parse(nowIso) - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(mins)) return "";
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return shortDateUtc(iso);
}
