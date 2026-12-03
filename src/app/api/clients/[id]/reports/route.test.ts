import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import type { Client } from "@/db/schema";
import { reportSchedules } from "@/db/schema";
import { createTestDb, type TestDb } from "@/lib/metrics/__testdb__/harness";

/**
 * Saving a report schedule, and "Send now" — against PGlite.
 *
 * 🔴 The Dec 2026 email. A weekly schedule (09:00, Chicago) was switched on
 * during a Tuesday, and the next cron run emailed last week's report to the
 * client at 13:04 their time — a day late, at an hour nobody chose. Switching
 * on now starts the schedule at the NEXT send time; these tests hold the save
 * route to that, through the same send function the cron calls.
 *
 * Only the edges are faked: who is signed in, the audit log, and the email
 * provider. The schedule maths, the claim on `report_sends` and the pointer's
 * SQL all run for real.
 */

let harness: { db: TestDb; close: () => Promise<void> };
vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

const CLIENT_ID = "11111111-1111-4111-8111-111111111111";
const AGENCY = "aaaaaaaa-0000-4000-8000-00000000000a";
const TZ = "America/Chicago";
const CLIENT = {
  id: CLIENT_ID,
  agencyId: AGENCY,
  slug: "kugler",
  name: "Kugler",
  timezone: TZ,
  status: "active",
} as Client;

vi.mock("@/lib/auth", () => ({
  requireClient: async () => ({ client: CLIENT }),
  getSessionUser: async () => ({ userId: "user-1", agencyId: AGENCY, role: "agency", slugs: [] }),
}));

vi.mock("@/lib/audit", () => ({
  record: async () => undefined,
  requestContext: () => ({ ip: null, userAgent: null }),
}));

const delivered: { to: string[]; subject: string }[] = [];
vi.mock("@/lib/email-domains/deliver", () => ({
  senderFor: async () => null,
  sendForAgency: async (_agency: string, msg: { to: string[]; subject: string }) => {
    delivered.push(msg);
    return { id: "provider-1" };
  },
}));

vi.mock("@/lib/reports/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/reports/email")>()),
  emailConfigured: () => true,
  emailConfig: () => ({ from: "Reports <reports@example.com>" }),
  senderProblem: () => null,
}));

let route: typeof import("./route");
let send: typeof import("@/lib/reports/send");

const ctx = { params: Promise.resolve({ id: CLIENT_ID }) };
const URL_BASE = `http://localhost/api/clients/${CLIENT_ID}/reports`;

async function put(body: Record<string, unknown>) {
  const res = await route.PUT(
    new NextRequest(URL_BASE, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ platform: "meta", ...body }),
    }),
    ctx,
  );
  expect(res.status).toBe(200);
  return res.json();
}

async function get() {
  const res = await route.GET(new NextRequest(`${URL_BASE}?platform=meta`), ctx);
  expect(res.status).toBe(200);
  return res.json();
}

async function scheduleRow() {
  const [row] = await harness.db.select().from(reportSchedules);
  return row;
}

const WEEKLY_9 = {
  enabled: true,
  cadence: "weekly",
  sendHour: 9,
  recipients: ["owner@example.com"],
};
/** Tuesday 1 Dec 2026, 11:00 in Chicago — the day the schedule was switched on. */
const TUESDAY = new Date("2026-12-01T17:00:00Z");
/** The cron run that sent the email, 13:04 in Chicago. */
const AT_19_04 = new Date("2026-12-01T19:04:29Z");

beforeAll(async () => {
  harness = await createTestDb();
  process.env.ENCRYPTION_KEY = "a".repeat(64);
  process.env.NEXT_PUBLIC_APP_URL = "https://dash.example.com/";
  route = await import("./route");
  send = await import("@/lib/reports/send");
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  // Only Date: PGlite's own timers must keep running.
  vi.useFakeTimers({ toFake: ["Date"] });
  delivered.length = 0;
  await harness.db.execute(
    sql.raw(
      `TRUNCATE report_sends, report_schedules, share_links, client_branding, dashboard_boards, clients RESTART IDENTITY CASCADE`,
    ),
  );
  await harness.db.execute(
    sql.raw(
      `INSERT INTO clients (id, name, slug, agency_id, timezone) VALUES ('${CLIENT_ID}', 'Kugler', 'kugler', '${AGENCY}', '${TZ}')`,
    ),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("🔴 switching a schedule on starts it at the next send time", () => {
  it("switched on during a Tuesday: nothing that afternoon, the first email next Monday 09:00", async () => {
    vi.setSystemTime(TUESDAY);
    const { schedule } = await put(WEEKLY_9);
    expect(schedule.lastSentPeriod).toBe("2026-11-29");

    const row = await scheduleRow();
    expect(await send.sendScheduledReport(CLIENT, row, AT_19_04)).toMatchObject({
      sent: false,
      reason: "already_sent",
    });
    expect(
      await send.sendScheduledReport(CLIENT, row, new Date("2026-12-07T14:59:00Z")),
    ).toMatchObject({ sent: false, reason: "too_early" });

    const monday = await send.sendScheduledReport(CLIENT, row, new Date("2026-12-07T15:00:00Z"));
    expect(monday.sent && monday.period.label).toBe("30 Nov – 6 Dec 2026");
    expect(delivered).toHaveLength(1);
  });

  it("turning it monthly on the 2nd does not email November at once", async () => {
    vi.setSystemTime(TUESDAY);
    await put(WEEKLY_9);
    vi.setSystemTime(new Date("2026-12-02T20:00:00Z"));
    const { schedule } = await put({ cadence: "monthly" });
    expect(schedule.lastSentPeriod).toBe("2026-11-30");

    expect(
      await send.sendScheduledReport(CLIENT, await scheduleRow(), new Date("2026-12-02T21:00:00Z")),
    ).toMatchObject({ sent: false, reason: "already_sent" });
    expect(delivered).toHaveLength(0);
  });

  it("saving the hour or the recipients moves nothing", async () => {
    vi.setSystemTime(TUESDAY);
    await put(WEEKLY_9);
    // A week on: a save that re-started the schedule would jump to 6 Dec and
    // drop the week whose Monday send the cron has not got to yet.
    vi.setSystemTime(new Date("2026-12-07T15:30:00Z"));
    const { schedule } = await put({ sendHour: 10, recipients: ["a@example.com", "b@example.com"] });
    expect(schedule.lastSentPeriod).toBe("2026-11-29");
  });

  it("🔴 on with no recipients, then an address added mid-week: no catch-up email", async () => {
    vi.setSystemTime(TUESDAY);
    const empty = await put({ ...WEEKLY_9, recipients: [] });
    expect(empty.schedule.lastSentPeriod).toBe(null);

    // Wednesday 9 Dec: last week's Monday has passed with nobody to send to.
    const wed = new Date("2026-12-09T20:00:00Z");
    vi.setSystemTime(wed);
    const added = await put({ recipients: ["owner@example.com"] });
    expect(added.schedule.lastSentPeriod).toBe("2026-12-06");
    expect(await send.sendScheduledReport(CLIENT, await scheduleRow(), wed)).toMatchObject({
      sent: false,
      reason: "already_sent",
    });
    expect(delivered).toHaveLength(0);
  });

  it("a schedule saved while off starts when it is switched on, not when it was created", async () => {
    vi.setSystemTime(new Date("2026-11-02T17:00:00Z"));
    const off = await put({ ...WEEKLY_9, enabled: false });
    expect(off.schedule.lastSentPeriod).toBeNull();

    vi.setSystemTime(TUESDAY);
    const on = await put({ enabled: true });
    expect(on.schedule.lastSentPeriod).toBe("2026-11-29");
  });
});

describe("Send now", () => {
  it("🔴 straight after switching on, sends last week once, then says when the next one goes", async () => {
    vi.setSystemTime(TUESDAY);
    const first = await put({ ...WEEKLY_9, sendNow: true });
    // The client's board, frozen into the link — not the standard report.
    expect(first).toMatchObject({ sent: true, period: "23 Nov – 29 Nov 2026", recipients: 1, document: "board" });

    const again = await put({ sendNow: true });
    expect(again).toMatchObject({ sent: false, alreadySent: true });
    // Words, not the internal "already_sent" it used to show in red.
    expect(again.error).toBe(
      "The 23 Nov – 29 Nov 2026 report has already been sent, and a report is never sent twice. " +
        "The next one, for 30 Nov – 6 Dec 2026, goes Mon 7 Dec at 09:00 (America/Chicago).",
    );
    expect(delivered).toHaveLength(1);
  });

  it("🔴 while the cron is mid-send, says so — not 'already sent' with that period as the next", async () => {
    vi.setSystemTime(new Date("2026-12-07T15:00:20Z"));
    await put(WEEKLY_9);
    // The cron's claim on this week, in the seconds before its email goes.
    await harness.db.execute(
      sql.raw(
        `INSERT INTO report_sends (client_id, platform, period_key, period_start, period_end, status)
         VALUES ('${CLIENT_ID}', 'meta', '2026-12-06', '2026-11-30', '2026-12-06', 'sending')`,
      ),
    );
    const res = await put({ sendNow: true });
    expect(res).toMatchObject({ sent: false, alreadySent: true });
    expect(res.error).toBe(
      "The 30 Nov – 6 Dec 2026 report is being sent right now, and a report is never sent twice. " +
        "The next one, for 7 Dec – 13 Dec 2026, goes Mon 14 Dec at 09:00 (America/Chicago).",
    );
    expect(delivered).toHaveLength(0);
  });

  it("sends before the send hour", async () => {
    vi.setSystemTime(TUESDAY);
    await put(WEEKLY_9);
    vi.setSystemTime(new Date("2026-12-07T13:00:00Z")); // Monday 07:00 in Chicago
    const res = await put({ sendNow: true });
    expect(res).toMatchObject({ sent: true, period: "30 Nov – 6 Dec 2026" });
  });

  it("asks for a recipient in words", async () => {
    vi.setSystemTime(TUESDAY);
    const res = await put({ ...WEEKLY_9, recipients: [], sendNow: true });
    expect(res).toMatchObject({
      sent: false,
      error: "Add at least one email address to send to.",
      alreadySent: false,
    });
  });
});

describe("GET", () => {
  it("🔴 reports what was SENT, not the schedule's pointer", async () => {
    vi.setSystemTime(TUESDAY);
    await put(WEEKLY_9);
    const before = await get();
    expect(before.schedule.lastSentPeriod).toBe("2026-11-29");
    // The pointer moved past last week, but nothing went out.
    expect(before.lastSend).toBeNull();

    await put({ sendNow: true });
    const after = await get();
    expect(after.lastSend).toMatchObject({ periodStart: "2026-11-23", periodEnd: "2026-11-29" });
    expect(after).not.toHaveProperty("alreadySent");
  });
});
