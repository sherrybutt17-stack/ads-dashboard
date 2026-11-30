import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./metrics/__testdb__/harness";
import type { SessionPayload } from "@/lib/session";
import { TICKET_LIST_LIMIT, formatUtc, relativeTime } from "@/lib/support-shared";

/**
 * Support tickets against a real Postgres: the tenant rule and the status
 * moves.
 *
 * 🔴 The tenant rule is the one that matters most and the one nothing else
 * sees: a guessed ticket id from another agency must read as "not found" for
 * every read AND every write, and a platform-team member must reach exactly
 * the agencies their role covers. Each of those is a WHERE clause, which a
 * type checker cannot tell from one that is missing.
 *
 * Not proved here: the row lock in `addReply` and `setStatus`. PGlite is one
 * connection, so two transactions can never overlap in this harness — a test
 * of the race would pass with the lock removed.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

/*
 * `auth.ts` is server-only (cookies, headers). The two role tests this module
 * uses from it are one-liners over `roles.ts`, used here for real.
 */
vi.mock("@/lib/auth", async () => {
  const roles = await import("@/lib/roles");
  return {
    isSuperadmin: (s: { role?: string } | null) => roles.isPlatformRole(s?.role),
    isAgencyOperator: (s: { role?: string } | null) => roles.isOperatorRole(s?.role),
  };
});

let support: typeof import("./support");

const AG_A = "a0000000-0000-4000-8000-000000000001";
const AG_B = "b0000000-0000-4000-8000-000000000002";
const AG_HOME = "c0000000-0000-4000-8000-000000000003";

const CLIENT_A1 = "a1000000-0000-4000-8000-000000000001";
const CLIENT_B1 = "b1000000-0000-4000-8000-000000000001";

const U_ANN = "a2000000-0000-4000-8000-000000000001"; // runs agency A
const U_BEN = "b2000000-0000-4000-8000-000000000001"; // runs agency B
const U_BOSS = "c2000000-0000-4000-8000-000000000001"; // superadmin, no stored role
const U_AGENT = "c2000000-0000-4000-8000-000000000002"; // support agent, agency A only
const U_ENG = "c2000000-0000-4000-8000-000000000003"; // engineer

const ann: SessionPayload = { userId: U_ANN, agencyId: AG_A, role: "agency", slugs: [] };
const ben: SessionPayload = { userId: U_BEN, agencyId: AG_B, role: "agency", slugs: [] };
const boss: SessionPayload = {
  userId: U_BOSS,
  agencyId: AG_HOME,
  role: "superadmin",
  slugs: [],
  platformRole: null,
  platformAgencyIds: [],
};
const agent: SessionPayload = {
  userId: U_AGENT,
  agencyId: AG_HOME,
  role: "superadmin",
  slugs: [],
  platformRole: "support_agent",
  platformAgencyIds: [AG_A],
};
const engineer: SessionPayload = {
  userId: U_ENG,
  agencyId: AG_HOME,
  role: "superadmin",
  slugs: [],
  platformRole: "engineer",
  platformAgencyIds: [],
};

beforeAll(async () => {
  harness = await createTestDb();
  support = await import("./support");
  for (const statement of [
    `INSERT INTO agencies (id, name, slug) VALUES
      ('${AG_A}', 'Alpha Agency', 'alpha'),
      ('${AG_B}', 'Beta Agency', 'beta'),
      ('${AG_HOME}', 'Growth Guild', 'growth-guild')`,
    `INSERT INTO clients (id, name, slug, agency_id) VALUES
      ('${CLIENT_A1}', 'Alpha Dental', 'alpha-dental', '${AG_A}'),
      ('${CLIENT_B1}', 'Beta Clinic', 'beta-clinic', '${AG_B}')`,
    `INSERT INTO users (id, agency_id, email, password_hash, role, name, platform_role) VALUES
      ('${U_ANN}', '${AG_A}', 'ann@alpha.test', 'x', 'agency', 'Ann Alpha', NULL),
      ('${U_BEN}', '${AG_B}', 'ben@beta.test', 'x', 'agency', 'Ben Beta', NULL),
      ('${U_BOSS}', '${AG_HOME}', 'boss@gg.test', 'x', 'superadmin', 'Bea Boss', NULL),
      ('${U_AGENT}', '${AG_HOME}', 'agent@gg.test', 'x', 'superadmin', 'Al Agent', 'support_agent'),
      ('${U_ENG}', '${AG_HOME}', 'eng@gg.test', 'x', 'superadmin', 'Eve Engineer', 'engineer')`,
    `INSERT INTO platform_member_agencies (user_id, agency_id) VALUES ('${U_AGENT}', '${AG_A}')`,
  ]) {
    await harness.db.execute(sql.raw(statement));
  }
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  await harness.db.execute(sql`DELETE FROM support_messages`);
  await harness.db.execute(sql`DELETE FROM support_tickets`);
});

async function raise(session: SessionPayload, subject = "Meta spend stopped updating", clientId: string | null = null) {
  const r = await support.createTicket(session, {
    subject,
    category: "integrations",
    priority: "normal",
    clientId,
    message: "Since Monday the spend reads zero.",
  });
  if (!r.ok) throw new Error(`could not raise a ticket: ${r.error}`);
  return r;
}

async function row(id: string) {
  const rows = (await harness.db.execute(sql`
    SELECT status::text AS status, last_message_from_support AS "fromSupport",
           last_message_at AS "lastMessageAt", resolved_at AS "resolvedAt",
           (SELECT COUNT(*)::int FROM support_messages m WHERE m.ticket_id = t.id) AS messages
      FROM support_tickets t WHERE id = ${id}
  `)).rows as { status: string; fromSupport: boolean; lastMessageAt: string; resolvedAt: string | null; messages: number }[];
  return rows[0];
}

describe("who sees which tickets", () => {
  it("🔴 an agency sees only its own, and another agency's ticket id is not found for any read or write", async () => {
    const mine = await raise(ann);
    const theirs = await raise(ben);

    expect((await support.listTickets(ann))!.map((t) => t.id)).toEqual([mine.id]);
    expect(await support.getTicket(ann, theirs.id)).toBeNull();
    expect(await support.addReply(ann, theirs.id, "Peeking")).toMatchObject({ ok: false, status: 404 });
    expect(await support.setStatus(ann, theirs.id, "resolved")).toMatchObject({ ok: false, status: 404 });

    // And nothing was written to it.
    expect(await row(theirs.id)).toMatchObject({ status: "open", messages: 1 });
  });

  it("a superadmin with no stored role sees every agency's tickets and can answer them", async () => {
    const a = await raise(ann);
    const b = await raise(ben);
    expect((await support.listTickets(boss))!.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
    expect(await support.getTicket(boss, b.id)).not.toBeNull();
    expect(support.mayAct(boss)).toBe(true);
    expect(await support.addReply(boss, b.id, "On it")).toMatchObject({ ok: true });
  });

  it("a support agent sees only the agencies assigned to them", async () => {
    const a = await raise(ann);
    const b = await raise(ben);

    expect((await support.listTickets(agent))!.map((t) => t.id)).toEqual([a.id]);
    expect(await support.getTicket(agent, b.id)).toBeNull();
    expect(await support.addReply(agent, b.id, "Hello")).toMatchObject({ ok: false, status: 404 });
    expect(await support.addReply(agent, a.id, "Hello")).toMatchObject({ ok: true });

    const unassigned: SessionPayload = { ...agent, platformAgencyIds: [] };
    expect(await support.listTickets(unassigned)).toEqual([]);
    expect(await support.ticketCounts(unassigned)).toMatchObject({ all: 0 });
  });

  it("an engineer reads every ticket but can't reply or change a status", async () => {
    const a = await raise(ann);
    const b = await raise(ben);

    expect((await support.listTickets(engineer))!.length).toBe(2);
    expect(await support.getTicket(engineer, a.id)).not.toBeNull();
    expect(support.mayAct(engineer)).toBe(false);
    expect(await support.addReply(engineer, a.id, "Looks fine to me")).toMatchObject({ ok: false, status: 403 });
    expect(await support.setStatus(engineer, b.id, "resolved")).toMatchObject({ ok: false, status: 403 });
    expect(await row(a.id)).toMatchObject({ status: "open", messages: 1 });
    expect(await row(b.id)).toMatchObject({ status: "open" });
  });

  it("🔴 a ticket can't be about another agency's client", async () => {
    const refused = await support.createTicket(ann, {
      subject: "About their client",
      category: "data",
      priority: "normal",
      clientId: CLIENT_B1,
      message: "Guessed id",
    });
    expect(refused).toMatchObject({ ok: false, status: 400 });
    expect(await support.listTickets(boss)).toEqual([]);

    const own = await raise(ann, "About our client", CLIENT_A1);
    expect((await support.getTicket(ann, own.id))!.ticket.clientName).toBe("Alpha Dental");
  });

  it("the platform team answers tickets but doesn't raise them", async () => {
    expect(
      await support.createTicket(boss, { subject: "Test", category: "other", priority: "normal", message: "Hi" }),
    ).toMatchObject({ ok: false, status: 403 });
  });
});

describe("status moves", () => {
  it("a support reply moves an open ticket to in progress and marks it answered", async () => {
    const t = await raise(ann);
    expect(await support.addReply(boss, t.id, "Looking now")).toMatchObject({
      ok: true,
      status: "in_progress",
      agencyId: AG_A,
      fromSupport: true,
    });
    expect(await row(t.id)).toMatchObject({ status: "in_progress", fromSupport: true, messages: 2 });
    expect(await support.ticketCounts(boss)).toMatchObject({ waiting: 0, in_progress: 1 });
  });

  it("an agency reply reopens a resolved ticket and puts it back on the team's list", async () => {
    const t = await raise(ann);
    await support.addReply(boss, t.id, "Fixed it");
    expect(await support.setStatus(boss, t.id, "resolved")).toMatchObject({ ok: true, status: "resolved" });
    expect((await row(t.id)).resolvedAt).not.toBeNull();

    expect(await support.addReply(ann, t.id, "Still broken")).toMatchObject({
      ok: true,
      status: "open",
      fromSupport: false,
    });
    expect(await row(t.id)).toMatchObject({ status: "open", fromSupport: false, resolvedAt: null, messages: 3 });
    expect(await support.ticketCounts(boss)).toMatchObject({ waiting: 1 });
  });

  it("🔴 an agency reopening without a reply marks it waiting on support and moves it to the top", async () => {
    const reopened = await raise(ann, "First");
    await support.addReply(boss, reopened.id, "Fixed it");
    await support.setStatus(boss, reopened.id, "resolved");
    // It was resolved days ago; another ticket has come in since.
    await harness.db.execute(
      sql`UPDATE support_tickets SET last_message_at = now() - interval '3 days' WHERE id = ${reopened.id}`,
    );
    const newer = await raise(ann, "Second");
    expect((await support.listTickets(boss))![0].id).toBe(newer.id);

    expect(await support.setStatus(ann, reopened.id, "open")).toMatchObject({ ok: true, status: "open", agencyId: AG_A });

    expect(await row(reopened.id)).toMatchObject({ status: "open", fromSupport: false, resolvedAt: null, messages: 2 });
    expect((await support.listTickets(boss))![0].id).toBe(reopened.id);
    expect(await support.ticketCounts(boss)).toMatchObject({ waiting: 2, open: 2 });
  });

  it("the team reopening a ticket doesn't make it look like the agency wrote", async () => {
    const t = await raise(ann);
    await support.addReply(boss, t.id, "Fixed it");
    await support.setStatus(boss, t.id, "resolved");
    await support.setStatus(boss, t.id, "open");
    expect(await row(t.id)).toMatchObject({ status: "open", fromSupport: true });
  });

  it("an agency can't mark its own ticket in progress", async () => {
    const t = await raise(ann);
    expect(await support.setStatus(ann, t.id, "in_progress")).toMatchObject({ ok: false, status: 403 });
    expect(await row(t.id)).toMatchObject({ status: "open" });
  });
});

describe("counts", () => {
  it("🔴 cover every ticket in scope, not only the newest the list loads", async () => {
    // 505 for agency A: every 5th resolved, every 2nd last answered by support.
    await harness.db.execute(sql`
      INSERT INTO support_tickets (agency_id, subject, status, last_message_from_support, last_message_at)
      SELECT ${AG_A}::uuid, 'Bulk ' || g,
             (CASE WHEN g % 5 = 0 THEN 'resolved' WHEN g % 3 = 0 THEN 'in_progress' ELSE 'open' END)::support_ticket_status,
             g % 2 = 0,
             now() - (g || ' minutes')::interval
        FROM generate_series(1, 505) AS g
    `);
    await raise(ben);
    await raise(ben, "Another");

    const expected = { all: 0, open: 0, in_progress: 0, resolved: 0, waiting: 0 };
    for (let g = 1; g <= 505; g++) {
      const status = g % 5 === 0 ? "resolved" : g % 3 === 0 ? "in_progress" : "open";
      expected.all++;
      expected[status]++;
      if (status !== "resolved" && g % 2 !== 0) expected.waiting++;
    }

    expect((await support.listTickets(ann))!.length).toBe(TICKET_LIST_LIMIT);
    expect(await support.ticketCounts(ann)).toEqual({ ...expected, active: expected.all - expected.resolved });
    expect(await support.ticketCounts(ben)).toMatchObject({ all: 2, open: 2, waiting: 2 });
    expect(await support.ticketCounts(boss)).toMatchObject({ all: 507, waiting: expected.waiting + 2 });
  });

  it("are nothing at all for a login with no support access", async () => {
    const client: SessionPayload = { userId: U_ANN, agencyId: AG_A, role: "client", slugs: [] };
    expect(await support.ticketCounts(client)).toBeNull();
    expect(await support.listTickets(client)).toBeNull();
  });
});

describe("privacy", () => {
  it("🔴 an agency is never sent the platform team's email addresses", async () => {
    const t = await raise(ann);
    await support.addReply(boss, t.id, "Hi Ann, looking now.");

    const seenByAgency = (await support.getTicket(ann, t.id))!;
    const fromSupport = seenByAgency.messages.find((m) => m.fromSupport)!;
    expect(fromSupport).toMatchObject({ authorName: "Bea Boss", authorEmail: null });
    expect(seenByAgency.messages.find((m) => !m.fromSupport)!.authorEmail).toBe("ann@alpha.test");
    expect(JSON.stringify(seenByAgency)).not.toContain("boss@gg.test");

    const seenByTeam = (await support.getTicket(boss, t.id))!;
    expect(seenByTeam.messages.find((m) => m.fromSupport)!.authorEmail).toBe("boss@gg.test");
  });

  it("🔴 audit rows keep an agency's IP and browser, never a platform-team member's", () => {
    const req = new Request("https://dash.example.com/api/support", {
      headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1", "user-agent": "Test browser" },
    });
    expect(support.supportAuditContext(ann, req)).toEqual({ ip: "203.0.113.9", userAgent: "Test browser" });
    expect(support.supportAuditContext(boss, req)).toEqual({ ip: null, userAgent: null });
    expect(support.supportAuditContext(agent, req)).toEqual({ ip: null, userAgent: null });
  });
});

describe("dates on the ticket pages", () => {
  it("🔴 are formatted in UTC, the same on the server and in every browser", () => {
    expect(formatUtc("2026-11-28T15:04:09Z")).toBe("Nov 28, 2026, 15:04 UTC");
    expect(formatUtc("2026-01-01T00:00:00Z")).toBe("Jan 1, 2026, 00:00 UTC");
    // Midnight UTC is still the 1st, wherever the machine running this is.
    expect(formatUtc("2026-03-01T00:30:00+00:00")).toBe("Mar 1, 2026, 00:30 UTC");
    expect(formatUtc("not a date")).toBe("");
  });

  it("🔴 measure 'ago' from the time the server passed in, not this machine's clock", () => {
    const now = "2020-06-15T12:00:00.000Z";
    expect(relativeTime("2020-06-15T11:59:30.000Z", now)).toBe("Just now");
    expect(relativeTime("2020-06-15T11:55:00.000Z", now)).toBe("5m ago");
    expect(relativeTime("2020-06-15T09:00:00.000Z", now)).toBe("3h ago");
    expect(relativeTime("2020-06-13T12:00:00.000Z", now)).toBe("2d ago");
    expect(relativeTime("2020-04-01T23:30:00.000Z", now)).toBe("Apr 1");
  });
});
