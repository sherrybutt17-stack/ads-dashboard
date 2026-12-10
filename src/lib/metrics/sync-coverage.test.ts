import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, CLIENT_A, CLIENT_B, type TestDb } from "./__testdb__/harness";
import { shiftDateKey, windowFromKeys } from "@/lib/dates";

/**
 * Which finished days a full sync has read whole.
 *
 * Two false alarms came from not knowing it (10 Dec 2026): an account that
 * rests at weekends had every weekend reported missing, and yesterday, half
 * loaded until the morning's sync, was reported as spend collapsing. Each run
 * logs the dates it pulled and when it started, and that is enough to tell.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

let q: typeof import("./queries");

/** Los Angeles: UTC-8 in December. */
const TZ = "America/Los_Angeles";

beforeAll(async () => {
  harness = await createTestDb();
  q = await import("./queries");
});

beforeEach(async () => {
  await harness.db.execute(sql.raw("DELETE FROM sync_runs"));
  await harness.db.execute(sql.raw("DELETE FROM tiktok_ad_accounts"));
});

afterAll(async () => {
  await harness?.close();
});

interface Run {
  kind?: string;
  startedAt: string;
  since: string | null;
  until: string | null;
  status?: string;
  rows?: number;
  accounts?: number;
  client?: string;
}

async function runs(list: Run[]) {
  for (const r of list) {
    const meta =
      r.since && r.until ? JSON.stringify({ since: r.since, until: r.until, accounts: r.accounts ?? 1 }) : "{}";
    await harness.db.execute(sql`
      INSERT INTO sync_runs (client_id, kind, status, started_at, rows_written, meta)
      VALUES (${r.client ?? CLIENT_A}, ${r.kind ?? "tiktok_daily"}, ${r.status ?? "success"},
              ${r.startedAt}::timestamptz, ${r.rows ?? 12}, ${meta}::jsonb)
    `);
  }
}

/** The nightly TikTok run at 14:30 UTC — 06:30 in Los Angeles — over 28 days. */
const nightly = (day: string, over: Partial<Run> = {}): Run => ({
  startedAt: `${day}T14:30:00Z`,
  since: shiftDateKey(day, -27),
  until: day,
  ...over,
});

const november = () => windowFromKeys("2026-11-01", "2026-11-30", TZ);

describe("getSyncCoverage", () => {
  it("🔴 counts a day only once a run started after it ended", async () => {
    await runs([nightly("2026-11-20")]);
    const c = await q.getSyncCoverage(CLIENT_A, november(), TZ, "tiktok");
    // Started at 06:30 on the 20th: the 19th was over, the 20th was not.
    expect(c?.through).toBe("2026-11-19");
    expect(c?.days.has("2026-11-19")).toBe(true);
    expect(c?.days.has("2026-11-20")).toBe(false);
    // Its window opens on 24 October, clipped here to November.
    expect(c?.days.has("2026-11-01")).toBe(true);
    expect(c?.days.size).toBe(19);
  });

  it("looks past the window: a later run reads its last days whole", async () => {
    await runs([nightly("2026-11-30"), nightly("2026-12-05")]);
    const c = await q.getSyncCoverage(CLIENT_A, november(), TZ, "tiktok");
    expect(c?.through).toBe("2026-12-04");
    expect(c?.days.has("2026-11-30")).toBe(true);
    // Each run reaches back 28 days: the first two of November were never read.
    expect(c?.days.has("2026-11-02")).toBe(false);
    expect(c?.days.size).toBe(28);
  });

  it("ignores runs that never read a finished day", async () => {
    await runs([
      // Opening the dashboard pulls today alone.
      { kind: "tiktok_intraday", startedAt: "2026-11-21T05:00:00Z", since: "2026-11-20", until: "2026-11-20" },
      // A failed run, and one with no account left to read.
      nightly("2026-11-22", { status: "failed" }),
      nightly("2026-11-23", { rows: 0, accounts: 0 }),
      // Another platform, another client.
      nightly("2026-11-24", { kind: "google_daily" }),
      nightly("2026-11-25", { client: CLIENT_B }),
      // TikTok's history import logs no dates.
      { kind: "tiktok_backfill", startedAt: "2026-11-26T14:00:00Z", since: null, until: null },
    ]);
    expect(await q.getSyncCoverage(CLIENT_A, november(), TZ, "tiktok")).toBeNull();
  });

  it("🔴 reads an account paused for a month, which returns no rows at all", async () => {
    // Paused since October: every nightly run succeeds and writes nothing.
    await runs([nightly("2026-11-30", { rows: 0 }), nightly("2026-12-05", { rows: 0 })]);
    const c = await q.getSyncCoverage(CLIENT_A, november(), TZ, "tiktok");
    expect(c?.through).toBe("2026-12-04");
    expect(c?.days.has("2026-11-29")).toBe(true);
  });

  it("🔴 never trusts an empty run of a TikTok account whose token is gone", async () => {
    // TikTok's sync logs that account as a success that wrote nothing.
    await harness.db.execute(sql`
      INSERT INTO tiktok_ad_accounts (client_id, advertiser_id, status, access_token_encrypted)
      VALUES (${CLIENT_A}, '700', 'active', NULL)
    `);
    await runs([nightly("2026-11-30", { rows: 0 })]);
    expect(await q.getSyncCoverage(CLIENT_A, november(), TZ, "tiktok")).toBeNull();
    // One that did write something is real data, token or no token.
    await runs([nightly("2026-11-29", { rows: 3 })]);
    expect((await q.getSyncCoverage(CLIENT_A, november(), TZ, "tiktok"))?.through).toBe("2026-11-28");
  });

  it("says nothing when nothing is on record", async () => {
    expect(await q.getSyncCoverage(CLIENT_A, november(), TZ, "tiktok")).toBeNull();
  });
});

describe("yesterdayStillLoading", () => {
  it("🔴 is true from midnight until the morning's run, and only then", async () => {
    // Runs on the 8th and the 9th; the 10th's has not come yet.
    await runs([nightly("2026-12-08"), nightly("2026-12-09")]);
    const at = (iso: string) => q.yesterdayStillLoading(CLIENT_A, TZ, "tiktok", new Date(iso));
    // 22:00 on the 9th in Los Angeles: yesterday is the 8th, read on the 9th.
    expect(await at("2026-12-10T06:00:00Z")).toBe(false);
    // 02:00 on the 10th: the 9th has only been read part-way through itself.
    expect(await at("2026-12-10T10:00:00Z")).toBe(true);
    await runs([nightly("2026-12-10")]);
    expect(await at("2026-12-10T15:00:00Z")).toBe(false);
  });

  it("is not a wait but a broken pipe once a whole morning was missed", async () => {
    await runs([nightly("2026-12-07")]);
    expect(await q.yesterdayStillLoading(CLIENT_A, TZ, "tiktok", new Date("2026-12-10T18:00:00Z"))).toBe(false);
  });

  it("claims nothing when no run is on record", async () => {
    expect(await q.yesterdayStillLoading(CLIENT_A, TZ, "tiktok", new Date("2026-12-10T18:00:00Z"))).toBe(false);
  });

  it("🔴 says the same for a whole book, each client in its own timezone", async () => {
    await runs([nightly("2026-12-08"), nightly("2026-12-09")]);
    // Sydney is already on the 11th: its 9th was over when the run began.
    await runs([nightly("2026-12-09", { client: CLIENT_B, startedAt: "2026-12-09T15:00:00Z" })]);
    const at = new Date("2026-12-10T10:00:00Z");
    const book = [
      { id: CLIENT_A, timezone: TZ },
      { id: CLIENT_B, timezone: "Australia/Sydney" },
    ];
    const loading = await q.yesterdaysStillLoading(book, at);
    expect([...loading]).toEqual([`${CLIENT_A}:tiktok`]);
    expect(await q.yesterdayStillLoading(CLIENT_A, TZ, "tiktok", at)).toBe(true);
    expect(await q.yesterdayStillLoading(CLIENT_B, "Australia/Sydney", "tiktok", at)).toBe(false);
  });
});
