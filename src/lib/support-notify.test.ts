import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./metrics/__testdb__/harness";
import { EmailError, type Outgoing } from "@/lib/reports/email";

/**
 * Who is emailed about a support ticket, and what the email says.
 *
 * 🔴 The recipient list is a permission decision made a second time, outside
 * the request that checked it: a role that may not answer tickets, or may not
 * see this agency, must not get its tickets by email either. Every branch of
 * that rule has a row below. The provider is replaced — nothing is sent.
 */

let harness: { db: TestDb; close: () => Promise<void> };

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(),
  sendForAgency: vi.fn(),
  configured: { value: true },
}));

vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

vi.mock("@/lib/reports/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/reports/email")>()),
  emailConfigured: () => mocks.configured.value,
  sendEmail: (...args: unknown[]) => mocks.sendEmail(...args),
}));

vi.mock("@/lib/email-domains/deliver", () => ({
  sendForAgency: (...args: unknown[]) => mocks.sendForAgency(...args),
}));

vi.mock("@/lib/app-url", () => ({ appBaseUrl: () => "https://dash.example.com" }));

let notify: typeof import("./support-notify");

const AG_A = "a0000000-0000-4000-8000-000000000001";
const AG_B = "b0000000-0000-4000-8000-000000000002";
const AG_HOME = "c0000000-0000-4000-8000-000000000003";
const CLIENT_A1 = "a1000000-0000-4000-8000-000000000001";

const U_ANN = "a2000000-0000-4000-8000-000000000001";

/** Every platform-team shape the rule distinguishes, plus the logins that must never be emailed. */
const PEOPLE: { id: string; email: string; role: string; platformRole: string | null; verified: boolean; status?: string; agencies?: string[] }[] = [
  { id: "c2000000-0000-4000-8000-000000000001", email: "boss@gg.test", role: "superadmin", platformRole: null, verified: true },
  { id: "c2000000-0000-4000-8000-000000000002", email: "legacy@gg.test", role: "staff", platformRole: null, verified: true },
  { id: "c2000000-0000-4000-8000-000000000003", email: "lead@gg.test", role: "superadmin", platformRole: "support_lead", verified: true },
  { id: "c2000000-0000-4000-8000-000000000004", email: "agent-a@gg.test", role: "superadmin", platformRole: "support_agent", verified: true, agencies: [AG_A] },
  { id: "c2000000-0000-4000-8000-000000000005", email: "onboard-b@gg.test", role: "superadmin", platformRole: "onboarding_specialist", verified: true, agencies: [AG_B] },
  { id: "c2000000-0000-4000-8000-000000000006", email: "eng@gg.test", role: "superadmin", platformRole: "engineer", verified: true },
  { id: "c2000000-0000-4000-8000-000000000007", email: "gone@gg.test", role: "superadmin", platformRole: "admin", verified: true, status: "disabled" },
  { id: "c2000000-0000-4000-8000-000000000008", email: "invited@gg.test", role: "superadmin", platformRole: "admin", verified: false },
  { id: U_ANN, email: "ann@alpha.test", role: "agency", platformRole: null, verified: true },
];

const TEAM_FOR_A = ["agent-a@gg.test", "boss@gg.test", "lead@gg.test", "legacy@gg.test"];
const TEAM_FOR_B = ["boss@gg.test", "lead@gg.test", "legacy@gg.test", "onboard-b@gg.test"];

beforeAll(async () => {
  harness = await createTestDb();
  notify = await import("./support-notify");
  await harness.db.execute(
    sql.raw(`INSERT INTO agencies (id, name, slug) VALUES
      ('${AG_A}', 'Alpha Agency', 'alpha'),
      ('${AG_B}', 'Beta Agency', 'beta'),
      ('${AG_HOME}', 'Growth Guild', 'growth-guild')`),
  );
  await harness.db.execute(
    sql.raw(`INSERT INTO clients (id, name, slug, agency_id) VALUES ('${CLIENT_A1}', 'Alpha Dental', 'alpha-dental', '${AG_A}')`),
  );
  for (const p of PEOPLE) {
    const agency = p.role === "agency" ? AG_A : AG_HOME;
    await harness.db.execute(sql`
      INSERT INTO users (id, agency_id, email, password_hash, role, name, status, platform_role, email_verified_at)
      VALUES (${p.id}, ${agency}, ${p.email}, 'x', ${p.role}, ${p.email.split("@")[0]}, ${p.status ?? "active"},
              ${p.platformRole}, ${p.verified ? sql`now()` : null})
    `);
    for (const a of p.agencies ?? []) {
      await harness.db.execute(sql`INSERT INTO platform_member_agencies (user_id, agency_id) VALUES (${p.id}, ${a})`);
    }
  }
});

afterAll(async () => {
  await harness.close();
});

let quiet: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  mocks.sendEmail.mockReset().mockResolvedValue({ id: "sent" });
  mocks.sendForAgency.mockReset().mockResolvedValue({ id: "sent", via: "platform", from: null, fellBack: null });
  mocks.configured.value = true;
  quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  await harness.db.execute(sql`DELETE FROM support_messages`);
  await harness.db.execute(sql`DELETE FROM support_tickets`);
  await harness.db.execute(sql`UPDATE users SET status = 'active' WHERE id = ${U_ANN}`);
});

afterEach(() => {
  quiet.mockRestore();
});

/** A ticket from Ann at Alpha, with its opening message. */
async function ticket(opts: { priority?: string; createdByEmail?: string | null; agencyId?: string } = {}) {
  const rows = (await harness.db.execute(sql`
    INSERT INTO support_tickets (agency_id, client_id, subject, category, priority, created_by_user_id, created_by_name, created_by_email)
    VALUES (${opts.agencyId ?? AG_A}, ${CLIENT_A1}, 'Meta spend <b>stopped</b>', 'integrations',
            ${opts.priority ?? "normal"}::support_ticket_priority, ${U_ANN}, 'Ann Alpha',
            ${opts.createdByEmail === undefined ? "ann@alpha.test" : opts.createdByEmail})
    RETURNING id::text AS id, number
  `)).rows as { id: string; number: number }[];
  const t = rows[0];
  const opening = await message(t.id, { body: "Since Monday the spend reads zero.\nEvery campaign." });
  return { ...t, opening };
}

async function message(ticketId: string, m: { body: string; fromSupport?: boolean; name?: string; email?: string }) {
  const rows = (await harness.db.execute(sql`
    INSERT INTO support_messages (ticket_id, author_user_id, author_name, author_email, from_support, body)
    VALUES (${ticketId}, ${U_ANN}, ${m.name ?? "Ann Alpha"}, ${m.email ?? "ann@alpha.test"}, ${m.fromSupport ?? false}, ${m.body})
    RETURNING id::text AS id
  `)).rows as { id: string }[];
  return rows[0].id;
}

const sent = (): Outgoing[] => mocks.sendEmail.mock.calls.map((c) => c[0] as Outgoing);

describe("who on the platform team is emailed", () => {
  it("🔴 everyone who can answer that agency's tickets, and nobody else", async () => {
    expect((await notify.supportRecipients(AG_A)).map((r) => r.email)).toEqual(TEAM_FOR_A);
    expect((await notify.supportRecipients(AG_B)).map((r) => r.email)).toEqual(TEAM_FOR_B);
  });

  it("counts a platform login with no stored role as a superadmin", async () => {
    const emails = (await notify.supportRecipients(AG_A)).map((r) => r.email);
    expect(emails).toContain("boss@gg.test");
    expect(emails).toContain("legacy@gg.test");
  });

  it("leaves out engineers, disabled logins, unverified addresses and agency logins", async () => {
    const emails = (await notify.supportRecipients(AG_A)).map((r) => r.email);
    for (const never of ["eng@gg.test", "gone@gg.test", "invited@gg.test", "ann@alpha.test"]) {
      expect(emails).not.toContain(never);
    }
  });

  it("🔴 emails an assigned-agency role only about the agencies assigned to it", async () => {
    expect((await notify.supportRecipients(AG_A)).map((r) => r.email)).not.toContain("onboard-b@gg.test");
    expect((await notify.supportRecipients(AG_B)).map((r) => r.email)).not.toContain("agent-a@gg.test");
    expect((await notify.supportRecipients(AG_HOME)).map((r) => r.email)).toEqual([
      "boss@gg.test",
      "lead@gg.test",
      "legacy@gg.test",
    ]);
  });

  it("🔴 reads a stored role it doesn't know as nobody, never as a superadmin", async () => {
    // The database refuses such a value; a hand edit or a rollback past it is how one appears.
    await harness.db.execute(sql`ALTER TABLE users DROP CONSTRAINT users_platform_role_check`);
    await harness.db.execute(sql`
      INSERT INTO users (id, agency_id, email, password_hash, role, platform_role, email_verified_at)
      VALUES ('c2000000-0000-4000-8000-000000000099', ${AG_HOME}, 'old-owner@gg.test', 'x', 'superadmin', 'owner', now())
    `);
    try {
      expect((await notify.supportRecipients(AG_A)).map((r) => r.email)).toEqual(TEAM_FOR_A);
    } finally {
      await harness.db.execute(sql`DELETE FROM users WHERE id = 'c2000000-0000-4000-8000-000000000099'`);
    }
  });
});

describe("subjects", () => {
  it("flag urgent and high tickets first, so they stand out in a full inbox", () => {
    const t = { number: 1042, subject: "Meta spend stopped", agencyName: "Alpha Agency" };
    expect(notify.platformSubject({ ...t, priority: "urgent" })).toBe("URGENT: [Support #1042] Meta spend stopped - Alpha Agency");
    expect(notify.platformSubject({ ...t, priority: "high" })).toBe("High: [Support #1042] Meta spend stopped - Alpha Agency");
    expect(notify.platformSubject({ ...t, priority: "normal" })).toBe("[Support #1042] Meta spend stopped - Alpha Agency");
  });

  it("can't be broken across lines by what someone typed", () => {
    expect(notify.platformSubject({ number: 7, subject: "Hi\r\nBcc: x@evil.test", agencyName: "A\nB", priority: "normal" })).toBe(
      "[Support #7] Hi Bcc: x@evil.test - A B",
    );
    expect(notify.agencySubject({ number: 7, subject: "Line\none" })).toBe("[Support #7] Line one");
  });
});

describe("a new ticket", () => {
  it("🔴 emails each team member separately, with the ticket's facts, its message and a link", async () => {
    const t = await ticket({ priority: "urgent" });
    await notify.notifyTicketOpened(t.id, t.opening);

    const mails = sent();
    expect(mails.map((m) => m.to)).toEqual(TEAM_FOR_A.map((e) => [e]));
    expect(mocks.sendForAgency).not.toHaveBeenCalled();

    const m = mails[0];
    expect(m.subject).toBe(`URGENT: [Support #${t.number}] Meta spend <b>stopped</b> - Alpha Agency`);
    expect(m.text).toContain("Agency: Alpha Agency");
    expect(m.text).toContain("Client: Alpha Dental");
    expect(m.text).toContain("Topic: Connections & integrations");
    expect(m.text).toContain("Priority: Urgent");
    expect(m.text).toContain("Raised by: Ann Alpha (ann@alpha.test)");
    expect(m.text).toContain("Since Monday the spend reads zero.\nEvery campaign.");
    expect(m.text).toContain(`https://dash.example.com/support/${t.id}`);
    // Typed text is escaped in the HTML part, never markup.
    expect(m.html).toContain("Meta spend &lt;b&gt;stopped&lt;/b&gt;");
    expect(m.html).not.toContain("<b>stopped</b>");
    expect(m.html).toContain("Since Monday the spend reads zero.<br>Every campaign.");
  });

  it("goes to that agency's assigned people, not another agency's", async () => {
    const t = await ticket({ agencyId: AG_B });
    await notify.notifyTicketOpened(t.id, t.opening);
    expect(sent().map((m) => m.to[0])).toEqual(TEAM_FOR_B);
  });

  it("🔴 never throws: one refused address is logged and the rest still go", async () => {
    mocks.sendEmail.mockRejectedValueOnce(new EmailError("Mailbox unavailable", 422, true, 422));
    const t = await ticket();
    await expect(notify.notifyTicketOpened(t.id, t.opening)).resolves.toBeUndefined();
    expect(sent()).toHaveLength(TEAM_FOR_A.length);
    expect(quiet).toHaveBeenCalled();
  });

  it("tries once more after the provider's 'too many requests', which sent nothing", async () => {
    mocks.sendEmail.mockRejectedValueOnce(new EmailError("Too many requests", 429, false, 429));
    const t = await ticket();
    await notify.notifyTicketOpened(t.id, t.opening);
    // The first address twice (refused, then sent), then everyone else.
    expect(sent().map((m) => m.to[0])).toEqual([TEAM_FOR_A[0], ...TEAM_FOR_A]);
  });

  it("doesn't retry an error that may have been delivered", async () => {
    mocks.sendEmail.mockRejectedValueOnce(new EmailError("Bad gateway", 502, false, 502));
    const t = await ticket();
    await notify.notifyTicketOpened(t.id, t.opening);
    expect(sent().map((m) => m.to[0])).toEqual(TEAM_FOR_A);
  });

  it("says so in the log, and sends nothing, when email isn't set up", async () => {
    mocks.configured.value = false;
    const t = await ticket();
    await notify.notifyTicketOpened(t.id, t.opening);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(quiet).toHaveBeenCalledWith(expect.stringContaining("email is not configured"));
  });
});

describe("a reply", () => {
  it("🔴 from the agency: the team gets that reply alone, never the rest of the thread", async () => {
    const t = await ticket({ priority: "high" });
    const reply = await message(t.id, { body: "Still zero this morning." });
    await notify.notifyTicketReply(t.id, reply);

    const mails = sent();
    expect(mails.map((m) => m.to[0])).toEqual(TEAM_FOR_A);
    expect(mails[0].subject).toBe(`High: [Support #${t.number}] Meta spend <b>stopped</b> - Alpha Agency`);
    expect(mails[0].text).toContain("New reply from Alpha Agency.");
    expect(mails[0].text).toContain("Still zero this morning.");
    expect(mails[0].text).not.toContain("Since Monday");
  });

  it("🔴 from the team: whoever raised it hears, from the agency's sender, without the team member's address", async () => {
    const t = await ticket();
    const reply = await message(t.id, {
      body: "Reconnected the ad account. Numbers back by tonight.",
      fromSupport: true,
      name: "Bea Boss",
      email: "boss@gg.test",
    });
    await notify.notifyTicketReply(t.id, reply);

    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.sendForAgency).toHaveBeenCalledTimes(1);
    const [agencyId, mail] = mocks.sendForAgency.mock.calls[0] as [string, Outgoing];
    expect(agencyId).toBe(AG_A);
    expect(mail.to).toEqual(["ann@alpha.test"]);
    expect(mail.subject).toBe(`[Support #${t.number}] Meta spend <b>stopped</b>`);
    expect(mail.text).toContain("Reconnected the ad account. Numbers back by tonight.");
    expect(mail.text).toContain(`https://dash.example.com/support/${t.id}`);
    expect(mail.text).not.toContain("Since Monday");
    expect(`${mail.text}${mail.html}`).not.toContain("boss@gg.test");
  });

  it("from the team: nobody to email when the ticket has no address on it", async () => {
    const t = await ticket({ createdByEmail: null });
    const reply = await message(t.id, { body: "Done.", fromSupport: true, email: "boss@gg.test" });
    await notify.notifyTicketReply(t.id, reply);
    expect(mocks.sendForAgency).not.toHaveBeenCalled();
  });

  it("🔴 from the team: not to someone whose login no longer opens the ticket", async () => {
    const t = await ticket();
    const reply = await message(t.id, { body: "Done.", fromSupport: true, email: "boss@gg.test" });
    await harness.db.execute(sql`UPDATE users SET status = 'disabled' WHERE id = ${U_ANN}`);
    await notify.notifyTicketReply(t.id, reply);
    expect(mocks.sendForAgency).not.toHaveBeenCalled();
  });

  it("never throws when the agency's email fails", async () => {
    mocks.sendForAgency.mockRejectedValueOnce(new Error("network down"));
    const t = await ticket();
    const reply = await message(t.id, { body: "Done.", fromSupport: true, email: "boss@gg.test" });
    await expect(notify.notifyTicketReply(t.id, reply)).resolves.toBeUndefined();
    expect(quiet).toHaveBeenCalled();
  });

  it("emails nobody about a message that isn't on that ticket", async () => {
    const a = await ticket();
    const b = await ticket();
    await notify.notifyTicketReply(a.id, b.opening);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.sendForAgency).not.toHaveBeenCalled();
  });
});
