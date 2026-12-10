import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, CLIENT_A, CLIENT_B, type TestDb } from "./__testdb__/harness";
import { eachDateKey, windowFromKeys } from "@/lib/dates";
import type { PaidLeadFilter } from "./queries";

/**
 * Ad leads whose card never enters New lead — booked straight from a calendar.
 *
 * Ads that send people to a booking page have GoHighLevel create their card
 * already in "Appointment Booked". Counting only New lead entries
 * showed 0 leads beside 16 appointments while Meta reported 15, and Ask told
 * the user their tracking was broken. Such a person now counts as one lead the
 * moment their card arrived — and nobody who was already counted may be counted
 * twice for it. Every case below is one of the ways that could go wrong.
 *
 * Run against real Postgres (PGlite): the whole rule is SQL.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

let q: typeof import("./queries");

const TZ = "America/Los_Angeles";
const TAG = "metaadsleads";
/** The default rule: a campaign id, or the tag a lead automation applies. */
const EITHER: PaidLeadFilter = { mode: "either", tag: TAG };
const ALL: PaidLeadFilter = { mode: "all", tag: "" };

const id = (kind: "c" | "o", n: number) => `${kind === "c" ? "cccccccc" : "00000000"}-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface Person {
  n: number;
  client?: string;
  meta?: string;
  gclid?: string;
  tagged?: boolean;
}

interface Card {
  n: number;
  person: number;
  client?: string;
  /** GoHighLevel's own creation time; absent where it gave none. */
  created?: string;
  moves: [stage: string | null, at: string][];
  counted?: boolean;
}

const at = (day: string, time = "18:00") => `${day}T${time}:00Z`;

const PEOPLE: Person[] = [
  // 1. The calendar: tagged by the automation, card created in Booked.
  { n: 1, tagged: true, meta: "camp_1" },
  // 2. An ordinary ad lead through New lead.
  { n: 2, tagged: true, meta: "camp_1" },
  // 3. A form lead, then a booking that made a second card in another pipeline.
  { n: 3, tagged: true },
  // 4. Booked first; the form's card reached New lead ten minutes later.
  { n: 4, meta: "camp_2" },
  // 5. Booked twice: two cards, neither through New lead.
  { n: 5, meta: "camp_2" },
  // 6. A card from last year whose first move we saw is a booking now.
  { n: 6, meta: "camp_2" },
  // 7. Not an ad lead at all: an outbound-email prospect in Booked.
  { n: 7 },
  // 8. Card only ever in unmapped stages: not on the dashboard.
  { n: 8, meta: "camp_1" },
  // 9. A Google click that booked.
  { n: 9, gclid: "g-1" },
  // 10. Arrived in Booked, then marked junk.
  { n: 10, meta: "camp_1" },
  // 11. Came back as a lead a month after booking: two separate leads.
  { n: 11, meta: "camp_1" },
  // 12. Another client's calendar lead.
  { n: 12, client: CLIENT_B, meta: "camp_1" },
  // 13. A shared copy the split gives to the other client.
  { n: 13, meta: "camp_1" },
];

const CARDS: Card[] = [
  { n: 1, person: 1, created: at("2026-11-04"), moves: [["appointment_booked", at("2026-11-04")]] },
  { n: 2, person: 2, created: at("2026-11-05"), moves: [["new_lead", at("2026-11-05")], ["appointment_booked", at("2026-11-06")]] },
  { n: 3, person: 3, created: at("2026-11-06"), moves: [["new_lead", at("2026-11-06")]] },
  { n: 30, person: 3, created: at("2026-11-07"), moves: [["appointment_booked", at("2026-11-07")]] },
  { n: 4, person: 4, created: at("2026-11-08", "18:00"), moves: [["appointment_booked", at("2026-11-08", "18:00")]] },
  { n: 40, person: 4, created: at("2026-11-08", "18:10"), moves: [["new_lead", at("2026-11-08", "18:10")]] },
  { n: 5, person: 5, created: at("2026-11-09"), moves: [["appointment_booked", at("2026-11-09")]] },
  { n: 50, person: 5, created: at("2026-11-12"), moves: [["appointment_booked", at("2026-11-12")]] },
  { n: 6, person: 6, created: at("2025-06-01"), moves: [["appointment_booked", at("2026-11-10")]] },
  { n: 7, person: 7, created: at("2026-11-11"), moves: [["appointment_booked", at("2026-11-11")]] },
  { n: 8, person: 8, created: at("2026-11-12"), moves: [[null, at("2026-11-12")]] },
  { n: 9, person: 9, created: at("2026-11-13"), moves: [["appointment_booked", at("2026-11-13")]] },
  { n: 10, person: 10, created: at("2026-11-14"), moves: [["appointment_booked", at("2026-11-14")], ["disqualified", at("2026-11-15")]] },
  { n: 11, person: 11, created: at("2026-10-02"), moves: [["appointment_booked", at("2026-10-02")]] },
  { n: 110, person: 11, created: at("2026-11-16"), moves: [["new_lead", at("2026-11-16")]] },
  { n: 12, person: 12, client: CLIENT_B, created: at("2026-11-04"), moves: [["appointment_booked", at("2026-11-04")]] },
  { n: 13, person: 13, created: at("2026-11-04"), moves: [["appointment_booked", at("2026-11-04")]], counted: false },
];

beforeAll(async () => {
  harness = await createTestDb();
  q = await import("./queries");
  const run = (s: string) => harness.db.execute(sql.raw(s));
  const lit = (v: string | null | undefined) => (v === null || v === undefined ? "NULL" : `'${v}'`);

  await run(`
    INSERT INTO contacts (id, client_id, ghl_contact_id, meta_campaign_id, gclid, tags, share_counted) VALUES
    ${PEOPLE.map((p) => {
      const client = p.client ?? CLIENT_A;
      const tags = p.tagged ? `ARRAY['${TAG}']::text[]` : "ARRAY[]::text[]";
      const counted = p.n === 13 ? "false" : "NULL";
      return `('${id("c", p.n)}', '${client}', 'p${p.n}', ${lit(p.meta)}, ${lit(p.gclid)}, ${tags}, ${counted})`;
    }).join(",\n")}
  `);
  await run(`
    INSERT INTO opportunities (id, client_id, ghl_opportunity_id, contact_id, ghl_created_at, share_counted) VALUES
    ${CARDS.map((c) => `('${id("o", c.n)}', '${c.client ?? CLIENT_A}', 'card${c.n}', '${id("c", c.person)}', ${lit(c.created)}, ${c.counted === false ? "false" : "NULL"})`).join(",\n")}
  `);
  await run(`
    INSERT INTO stage_transitions (client_id, opportunity_id, contact_id, to_canonical, changed_at, source) VALUES
    ${CARDS.flatMap((c) =>
      c.moves.map(
        ([stage, when]) =>
          `('${c.client ?? CLIENT_A}', '${id("o", c.n)}', '${id("c", c.person)}', ${stage ? `'${stage}'` : "NULL"}, '${when}', 'webhook')`,
      ),
    ).join(",\n")}
  `);
});

afterAll(async () => {
  await harness?.close();
});

const november = () => windowFromKeys("2026-11-01", "2026-11-30", TZ);
const october = () => windowFromKeys("2026-10-01", "2026-10-31", TZ);

describe("an ad lead whose card skips New lead", () => {
  it("🔴 counts once, when the card arrived, under the client's own rule", async () => {
    const f = await q.getFunnelCounts(CLIENT_A, november(), undefined, EITHER);
    // 1 calendar, 2 form, 3 form (its second card is the same person), 4 the
    // form ten minutes after the booking, 5 the first of two bookings, 10 the
    // junk one, 11 back through New lead a month after booking. Not 6 (last
    // year's card), 7 (not from an ad), 8 (unmapped), 9 (a Google lead), 13
    // (another client's share).
    expect(f.new_lead).toBe(7);
    // Every card that entered Booked in November, ad or not ... by the rule:
    // 1, 2, 3b, 4, 5, 5b, 6, 10. The arrival adds New lead rows only.
    expect(f.appointment_booked).toBe(8);
    // A lead booked straight in and then marked junk is a lead, not a
    // qualified one.
    expect(f.disqualified).toBe(1);
    expect(f.new_lead_qualified).toBe(6);
  });

  it("never counts the same person again for a later or second card", async () => {
    // Person 5 booked twice; person 3 booked after their form. Both once.
    const byDay = await q.getDailySeries(
      CLIENT_A,
      november(),
      TZ,
      eachDateKey(november(), TZ),
      undefined,
      EITHER,
    );
    const day = (k: string) => byDay.find((d) => d.dateKey === k)!.funnel.new_lead;
    expect(day("2026-11-07")).toBe(0);
    expect(day("2026-11-12")).toBe(0);
    expect(day("2026-11-08")).toBe(1);
    expect(day("2026-11-09")).toBe(1);
  });

  it("dates an old card by when it was created, not the first move we saw", async () => {
    const lastYear = windowFromKeys("2025-06-01", "2025-06-30", TZ);
    const f = await q.getFunnelCounts(CLIENT_A, lastYear, undefined, EITHER);
    expect(f.new_lead).toBe(1);
  });

  it("counts a booking and a later New lead as two leads, a month apart", async () => {
    const oct = await q.getFunnelCounts(CLIENT_A, october(), undefined, EITHER);
    expect(oct.new_lead).toBe(1);
    const nov = await q.getFunnelCounts(CLIENT_A, november(), undefined, EITHER);
    expect(nov.new_lead).toBe(7);
  });

  it("is a Google lead on the Google view", async () => {
    const f = await q.getFunnelCounts(CLIENT_A, november(), undefined, EITHER, "google");
    expect(f.new_lead).toBe(1);
    expect(f.appointment_booked).toBe(1);
  });

  it("🔴 with every lead counted, still only people an ad platform identifies", async () => {
    const f = await q.getFunnelCounts(CLIENT_A, november(), undefined, ALL);
    // The ad people above plus the Google click; never the outbound prospect
    // (person 7), whose pipeline was mapped without a New lead stage.
    expect(f.new_lead).toBe(8);
    expect(f.appointment_booked).toBe(10);
  });

  it("never reads another client's cards", async () => {
    const b = await q.getFunnelCounts(CLIENT_B, november(), undefined, EITHER);
    expect(b.new_lead).toBe(1);
    expect(b.appointment_booked).toBe(1);
  });
});

describe("every screen agrees on those leads", () => {
  it("🔴 the period, its days, its campaigns, its hours and the book", async () => {
    const w = november();
    const total = (await q.getFunnelCounts(CLIENT_A, w, undefined, EITHER)).new_lead;
    expect(total).toBe(7);

    const days = await q.getDailySeries(CLIENT_A, w, TZ, eachDateKey(w, TZ), undefined, EITHER);
    expect(days.reduce((n, d) => n + d.funnel.new_lead, 0)).toBe(total);

    const byCampaign = await q.getLeadsByCampaign(CLIENT_A, w, EITHER);
    expect([...byCampaign.values()].reduce((n, v) => n + v, 0)).toBe(total);
    // Person 3 is tagged with no campaign id: Unattributed.
    expect(byCampaign.get("camp_1")).toBe(4);
    expect(byCampaign.get("camp_2")).toBe(2);
    expect(byCampaign.get("")).toBe(1);

    const stages = await q.getFunnelByCampaign(CLIENT_A, w, EITHER);
    expect([...stages.values()].reduce((n, s) => n + (s.new_lead ?? 0), 0)).toBe(total);

    const heat = await q.getLeadArrivalHeatmap(CLIENT_A, w, TZ, EITHER);
    expect(heat.total).toBe(total);

    const split = await q.getLeadAttributionBreakdown(CLIENT_A, w, EITHER);
    expect(split.paid).toBe(total);
    // The total is every lead, whichever tab is open: Google's calendar lead
    // (person 9) is in it here, and the Meta ones are on the Google tab.
    expect(split.total).toBe(total + 1);
    const google = await q.getLeadAttributionBreakdown(CLIENT_A, w, EITHER, "google");
    expect(google).toMatchObject({ paid: 1, total: total + 1 });

    const [book] = (
      await q.getBookAggregates([
        { clientId: CLIENT_A, current: w, previous: october(), filter: EITHER },
      ])
    ).filter((r) => r.bucket === "current");
    // The book's rule also accepts Google leads: person 9.
    expect(book.funnel.new_lead).toBe(total + 1);
  });

  it("counts every lead the same in the book when the client counts them all", async () => {
    const w = november();
    const total = (await q.getFunnelCounts(CLIENT_A, w, undefined, ALL)).new_lead;
    const [book] = (
      await q.getBookAggregates([{ clientId: CLIENT_A, current: w, previous: october(), filter: ALL }])
    ).filter((r) => r.bucket === "current");
    expect(book.funnel.new_lead).toBe(total);
  });
});
