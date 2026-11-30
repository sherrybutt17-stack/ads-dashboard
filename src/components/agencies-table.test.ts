import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgenciesTable, formatDay, relativeDay } from "./AgenciesTable";
import type { AgencyRow } from "@/lib/platform-admin";

/*
 * 🔴 The Agencies table renders twice: on the server, then in the browser to
 * hydrate. Its dates were formatted in each machine's own timezone and "3 days
 * ago" was measured against each machine's own clock, so the two renders could
 * print different text and React would throw the server's HTML away. Dates are
 * now UTC, and "now" comes down from the page.
 *
 * The machine's timezone is moved to UTC+14 for this file, so a formatter that
 * quietly went back to local time fails here and not only on a laptop that
 * happens to sit east of London.
 */

const NOW = "2026-11-28T12:00:00.000Z";
const savedTz = process.env.TZ;

beforeAll(() => {
  process.env.TZ = "Pacific/Kiritimati";
});

afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

describe("formatDay", () => {
  it("🔴 formats in UTC, whatever the machine's timezone", () => {
    // 23:30 UTC on the 3rd is already the 4th at UTC+14.
    expect(new Date("2026-11-03T23:30:00Z").toLocaleDateString("en-US", { day: "numeric" })).toBe("4");
    expect(formatDay("2026-11-03T23:30:00Z", NOW)).toBe("Nov 3");
  });

  it("adds the year only outside the current one", () => {
    expect(formatDay("2026-01-05T10:00:00Z", NOW)).toBe("Jan 5");
    expect(formatDay("2025-12-30T10:00:00Z", NOW)).toBe("Dec 30, 2025");
  });
});

describe("relativeDay", () => {
  it("🔴 measures from the server's now, never the browser's clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    try {
      expect(relativeDay("2026-11-28T08:00:00Z", NOW)).toBe("Today");
      expect(relativeDay("2026-11-27T08:00:00Z", NOW)).toBe("Yesterday");
      expect(relativeDay("2026-11-18T08:00:00Z", NOW)).toBe("10 days ago");
      expect(relativeDay("2026-09-01T08:00:00Z", NOW)).toBe("Sep 1");
      expect(relativeDay("2025-09-01T08:00:00Z", NOW)).toBe("Sep 1, 2025");
    } finally {
      vi.useRealTimers();
    }
  });
});

const row = (over: Partial<AgencyRow> = {}): AgencyRow => ({
  id: "ag-1",
  name: "Northside Agency",
  suspended: false,
  activeClients: 6,
  healthyClients: 3,
  brokenClients: 2,
  silentCrm: 1,
  needingAttention: 3,
  problems: [{ label: "Facebook sign-in expired", clients: 2 }],
  totalClients: 8,
  owner: "Sam Owner",
  joinedAt: "2026-03-01T00:00:00.000Z",
  lastActiveAt: "2026-11-27T08:00:00.000Z",
  ...over,
});

const render = (props: Parameters<typeof AgenciesTable>[0]) =>
  renderToStaticMarkup(createElement(AgenciesTable, props));

describe("AgenciesTable", () => {
  it("shows client counts and no money", () => {
    const html = render({ rows: [row()], now: NOW });
    for (const heading of ["Agency", "Active clients", "Healthy clients", "Owner", "Joined", "Last active"]) {
      expect(html).toContain(`>${heading}</th>`);
    }
    expect(html).toContain("3<span");
    expect(html).toContain(" · 2 broken");
    expect(html).toContain(" · 1 silent");
    expect(html).toContain("+2 paused/archived");
    expect(html).toContain(">Mar 1<");
    expect(html).toContain(">Yesterday<");
    expect(html).not.toMatch(/\$|Monthly|Billed|Paying|Trial|Past due|Billing/);
  });

  it("marks a suspended agency beside its name", () => {
    expect(render({ rows: [row()], now: NOW })).not.toContain("Suspended");
    expect(render({ rows: [row({ suspended: true })], now: NOW })).toContain(">Suspended</span>");
  });

  it("says why the table is empty when it was given a reason", () => {
    expect(render({ rows: [], now: NOW })).toContain("No agencies match.");
    expect(render({ rows: [], now: NOW, emptyNote: "No agencies are assigned to you yet." })).toContain(
      "No agencies are assigned to you yet.",
    );
  });
});
