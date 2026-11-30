import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { sql, type SQL } from "drizzle-orm";
import { NextRequest } from "next/server";
import { createTestDb, type TestDb } from "@/lib/metrics/__testdb__/harness";
import type { SessionPayload } from "@/lib/session";
import type { PlatformRole } from "@/lib/platform-roles";

/**
 * Team & roles, against a real Postgres.
 *
 * The rules themselves are pure and pinned in `platform-roles.test.ts`. What
 * needs a database is everything this module does with them: that the ladder
 * is applied to the rows as they are, that the last superadmin is counted
 * under a lock (with every login from before roles counted as one), that an
 * invite never leaves a half-made login behind — which, with no stored role,
 * would be a full superadmin — and that the activity log names who acted.
 */

let harness: { db: TestDb; close: () => Promise<void> };

vi.mock("server-only", () => ({}));
vi.mock("@/db", () => ({
  get db() {
    return harness.db;
  },
  schema: {},
}));

/*
 * 🔴 Nothing is emailed. The invite link comes from this fake, which a test
 * can also make fail, or report as not emailed.
 */
const issueAccessLink = vi.fn();
vi.mock("@/lib/access-links", () => ({
  issueAccessLink: (...args: unknown[]) => issueAccessLink(...args),
}));

/** Whoever the routes see as signed in. */
let signedIn: SessionPayload | null = null;
vi.mock("@/lib/auth", () => ({
  getSessionUser: async () => signedIn,
  superadminGuard: async () =>
    signedIn && (signedIn.role === "superadmin" || signedIn.role === "staff")
      ? null
      : new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }),
}));

let team: typeof import("./team");
let inviteRoute: typeof import("@/app/api/team/route");
let memberRoute: typeof import("@/app/api/team/[id]/route");

/** Growth Guild's own agency: no RFC version bits, so `.uuid()` refused it. */
const HOME = "00000000-0000-0000-0000-000000000001";
const RD = "aaaaaaaa-0000-4000-8000-00000000000a";
/** Well-formed, but no agency has it. */
const NOWHERE = "bbbbbbbb-0000-4000-8000-00000000000b";

async function rows<T = Record<string, unknown>>(q: SQL): Promise<T[]> {
  return ((await harness.db.execute(q)) as unknown as { rows: T[] }).rows;
}

/** A platform login, straight into the table. A null role is a login from before roles existed. */
async function login(
  email: string,
  platformRole: string | null,
  opts: { role?: "superadmin" | "staff"; status?: "active" | "disabled" } = {},
): Promise<string> {
  const [r] = await rows<{ id: string }>(sql`
    INSERT INTO users (agency_id, email, password_hash, role, platform_role, status, email_verified_at, last_login_at)
    VALUES (${HOME}, ${email}, 'x', ${opts.role ?? "superadmin"}, ${platformRole}, ${opts.status ?? "active"}, now(), now())
    RETURNING id::text AS id`);
  return r.id;
}

/** A session as `getSessionUser` builds it for that login. */
const as = (userId: string, platformRole: PlatformRole | null): SessionPayload => ({
  userId,
  agencyId: HOME,
  role: "superadmin",
  slugs: [],
  platformRole,
  platformAgencyIds: [],
});

/** The first-run shared-password session: superadmin power, and no row of its own. */
const SHARED: SessionPayload = { userId: "shared", agencyId: HOME, role: "staff", slugs: [] };

const stateOf = async (id: string) =>
  (await rows<{ platform_role: string | null; status: string }>(sql`SELECT platform_role, status FROM users WHERE id = ${id}`))[0];

const usersCalled = async (email: string) => rows(sql`SELECT id FROM users WHERE email = ${email}`);

const activeSuperadmins = async () =>
  (
    await rows<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM users
      WHERE role IN ('superadmin', 'staff') AND status = 'active'
        AND (platform_role IS NULL OR platform_role = 'superadmin')`)
  )[0].n;

beforeAll(async () => {
  // Invites refuse to start without a signing secret; the link itself is faked.
  vi.stubEnv("AUTH_SECRET", "team-test-secret");
  harness = await createTestDb();
  team = await import("./team");
  inviteRoute = await import("@/app/api/team/route");
  memberRoute = await import("@/app/api/team/[id]/route");
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await harness.close();
});

beforeEach(async () => {
  await harness.db.execute(sql`TRUNCATE users, platform_member_agencies, audit_log, agencies CASCADE`);
  await harness.db.execute(sql`
    INSERT INTO agencies (id, name, slug)
    VALUES (${HOME}, 'Growth Guild', 'growth-guild'), (${RD}, 'Reflexion Digital', 'reflexion')`);
  issueAccessLink.mockReset();
  issueAccessLink.mockImplementation(async ({ user }: { user: { id: string } }) => ({
    kind: "invite",
    url: `http://localhost/invite?token=${user.id}`,
    expiresAt: new Date().toISOString(),
    lifetime: "7 days",
    emailed: true,
    emailProblem: null,
  }));
  signedIn = null;
});

describe("the ladder", () => {
  it("an admin can't change an admin or a superadmin, or make one", async () => {
    const boss = await login("boss@gg.test", "admin");
    const peer = await login("peer@gg.test", "admin");
    const top = await login("top@gg.test", null);
    const agent = await login("agent@gg.test", "support_agent");
    const admin = as(boss, "admin");

    expect(await team.updateMember(admin, peer, { status: "disabled" })).toMatchObject({ ok: false, status: 403 });
    expect(await team.updateMember(admin, top, { platformRole: "engineer" })).toMatchObject({ ok: false, status: 403 });
    expect(await team.updateMember(admin, agent, { platformRole: "admin" })).toMatchObject({ ok: false, status: 403 });
    expect(await team.updateMember(admin, agent, { platformRole: "superadmin" })).toMatchObject({ ok: false, status: 403 });
    expect(await team.updateMember(admin, agent, { platformRole: "support_lead" })).toEqual({ ok: true });

    expect(await stateOf(peer)).toEqual({ platform_role: "admin", status: "active" });
    expect(await stateOf(top)).toEqual({ platform_role: null, status: "active" });
    expect((await stateOf(agent)).platform_role).toBe("support_lead");
  });

  it("a superadmin manages other superadmins, and can make one", async () => {
    const me = await login("me@gg.test", "superadmin");
    const other = await login("other@gg.test", null);
    const agent = await login("agent@gg.test", "support_agent");
    const s = as(me, "superadmin");

    expect(await team.updateMember(s, other, { platformRole: "admin" })).toEqual({ ok: true });
    expect(await team.updateMember(s, agent, { platformRole: "superadmin" })).toEqual({ ok: true });
    expect((await stateOf(other)).platform_role).toBe("admin");
    expect((await stateOf(agent)).platform_role).toBe("superadmin");
  });

  it("nobody changes their own login, and only team managers change anyone", async () => {
    const me = await login("me@gg.test", "superadmin");
    const lead = await login("lead@gg.test", "support_lead");
    const agent = await login("agent@gg.test", "support_agent");

    expect(await team.updateMember(as(me, "superadmin"), me, { status: "disabled" })).toMatchObject({ status: 403 });
    expect(await team.updateMember(as(lead, "support_lead"), agent, { status: "disabled" })).toMatchObject({ status: 403 });
    expect(await stateOf(agent)).toEqual({ platform_role: "support_agent", status: "active" });
  });

  it("🔴 judges the manager by their row as it is now, not by the session", async () => {
    // Demoted a moment ago: the session still says superadmin, the row says admin.
    const me = await login("me@gg.test", "admin");
    const top = await login("top@gg.test", "superadmin");
    expect(await team.updateMember(as(me, "superadmin"), top, { platformRole: "engineer" })).toMatchObject({ status: 403 });
    expect((await stateOf(top)).platform_role).toBe("superadmin");
  });

  it("an assigned-scope role needs at least one agency", async () => {
    const me = await login("me@gg.test", "superadmin");
    const eng = await login("eng@gg.test", "engineer");
    expect(await team.updateMember(as(me, "superadmin"), eng, { platformRole: "support_agent" })).toMatchObject({ status: 400 });
    expect(await team.updateMember(as(me, "superadmin"), eng, { platformRole: "support_agent", agencyIds: [NOWHERE] })).toMatchObject({
      status: 400,
    });
    expect((await stateOf(eng)).platform_role).toBe("engineer");
  });
});

describe("🔴 always at least one superadmin", () => {
  it("counts logins with no stored role, and legacy staff, as superadmins", async () => {
    const legacy = await login("legacy@gg.test", null);
    const staff = await login("staff@gg.test", null, { role: "staff" });
    const explicit = await login("explicit@gg.test", "superadmin");

    // The shared session has no row, so it is not one of the superadmins counted.
    expect(await team.updateMember(SHARED, explicit, { platformRole: "admin" })).toEqual({ ok: true });
    expect(await team.updateMember(SHARED, staff, { status: "disabled" })).toEqual({ ok: true });
    expect(await team.updateMember(SHARED, legacy, { platformRole: "admin" })).toEqual({
      ok: false,
      status: 409,
      error: "There must always be at least one superadmin.",
    });
    expect(await team.updateMember(SHARED, legacy, { status: "disabled" })).toMatchObject({ status: 409 });
    expect(await stateOf(legacy)).toEqual({ platform_role: null, status: "active" });
  });

  it("doesn't count a disabled superadmin", async () => {
    const live = await login("live@gg.test", null);
    await login("gone@gg.test", "superadmin", { status: "disabled" });
    expect(await team.updateMember(SHARED, live, { platformRole: "admin" })).toMatchObject({ status: 409 });
  });

  it("🔴 two demotions at the same moment can't both pass", async () => {
    const a = await login("a@gg.test", "superadmin");
    const b = await login("b@gg.test", null);
    const results = await Promise.all([
      team.updateMember(SHARED, a, { platformRole: "admin" }),
      team.updateMember(SHARED, b, { platformRole: "admin" }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([expect.objectContaining({ status: 409 })]);
    expect(await activeSuperadmins()).toBe(1);
  });

  it("🔴 two superadmins demoting each other at the same moment leave one", async () => {
    const a = await login("a@gg.test", "superadmin");
    const b = await login("b@gg.test", null);
    const results = await Promise.all([
      team.updateMember(as(a, "superadmin"), b, { platformRole: "admin" }),
      team.updateMember(as(b, null), a, { status: "disabled" }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await activeSuperadmins()).toBe(1);
  });
});

describe("🔴 removing a team login", () => {
  it("never removes the last active superadmin, even when two remove each other at once", async () => {
    const a = await login("a@gg.test", null);
    const b = await login("b@gg.test", "superadmin");
    const results = await Promise.all([
      team.removeMember(as(a, null), b),
      team.removeMember(as(b, "superadmin"), a),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    // The loser is refused either as the last superadmin (409) or because its
    // own login is already gone (403) — whichever ran second. Never both removed.
    expect(results.filter((r) => !r.ok)).toEqual([expect.objectContaining({ ok: false })]);
    expect(await activeSuperadmins()).toBe(1);
  });

  it("refuses to remove the only active superadmin", async () => {
    const only = await login("only@gg.test", null);
    await login("off@gg.test", "superadmin", { status: "disabled" });
    expect(await team.removeMember(SHARED, only)).toMatchObject({ ok: false, status: 409 });
    expect(await activeSuperadmins()).toBe(1);
  });

  it("follows the ladder, and nobody removes themselves", async () => {
    const boss = await login("boss@gg.test", null);
    const admin = await login("admin@gg.test", "admin");
    const otherAdmin = await login("other@gg.test", "admin");
    const agent = await login("agent@gg.test", "support_agent");
    expect(await team.removeMember(as(admin, "admin"), otherAdmin)).toMatchObject({ ok: false, status: 403 });
    expect(await team.removeMember(as(admin, "admin"), boss)).toMatchObject({ ok: false, status: 403 });
    expect(await team.removeMember(as(admin, "admin"), admin)).toMatchObject({ ok: false, status: 400 });
    expect(await team.removeMember(as(agent, "support_agent"), admin)).toMatchObject({ ok: false, status: 403 });
    expect(await team.removeMember(as(admin, "admin"), agent)).toEqual({ ok: true });
    expect(await usersCalled("agent@gg.test")).toEqual([]);
    expect(await team.removeMember(as(boss, null), otherAdmin)).toEqual({ ok: true });
  });

  it("is recorded as team.remove, with who did it", async () => {
    const boss = await login("boss@gg.test", null);
    const agent = await login("agent@gg.test", "support_agent");
    expect(await team.removeMember(as(boss, null), agent)).toEqual({ ok: true });
    const [row] = await rows<{ action: string; metadata: Record<string, unknown> }>(
      sql`SELECT action, metadata FROM audit_log WHERE action = 'team.remove'`,
    );
    expect(row.metadata).toMatchObject({ email: "agent@gg.test", role: "support_agent", actorUserId: boss, actorEmail: "boss@gg.test" });
  });
});

describe("🔴 inviting is all or nothing", () => {
  it("stores the role in the same row, and 'superadmin' explicitly", async () => {
    const me = await login("me@gg.test", "superadmin");
    const r = await team.inviteMember(as(me, "superadmin"), { email: "New@GG.test", platformRole: "superadmin" });
    expect(r).toMatchObject({ ok: true });
    expect(await rows(sql`SELECT role, platform_role, agency_id::text AS agency FROM users WHERE email = 'new@gg.test'`)).toEqual([
      { role: "superadmin", platform_role: "superadmin", agency: HOME },
    ]);
  });

  it("checks every agency before creating anything", async () => {
    const me = await login("me@gg.test", "superadmin");
    const r = await team.inviteMember(as(me, "superadmin"), {
      email: "agent@gg.test",
      platformRole: "support_agent",
      agencyIds: [RD, NOWHERE],
    });
    expect(r).toEqual({ ok: false, status: 400, error: "One of those agencies doesn't exist." });
    expect(await usersCalled("agent@gg.test")).toEqual([]);
    expect(await rows(sql`SELECT * FROM platform_member_agencies`)).toEqual([]);
    expect(issueAccessLink).not.toHaveBeenCalled();
  });

  it("removes the login when its agencies can't be saved", async () => {
    const me = await login("me@gg.test", "superadmin");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    // The failure the review found: the login written, the next step refused.
    await harness.db.execute(sql.raw(`
      CREATE FUNCTION refuse_assignment() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'assignment refused'; END $$ LANGUAGE plpgsql`));
    await harness.db.execute(sql.raw(`
      CREATE TRIGGER refuse_assignment BEFORE INSERT ON platform_member_agencies
        FOR EACH ROW EXECUTE FUNCTION refuse_assignment()`));
    try {
      const r = await team.inviteMember(as(me, "superadmin"), {
        email: "agent@gg.test",
        platformRole: "support_agent",
        agencyIds: [RD],
      });
      expect(r).toMatchObject({ ok: false, status: 500 });
      expect(await usersCalled("agent@gg.test")).toEqual([]);
    } finally {
      await harness.db.execute(sql.raw(`DROP TRIGGER refuse_assignment ON platform_member_agencies`));
      await harness.db.execute(sql.raw(`DROP FUNCTION refuse_assignment()`));
      quiet.mockRestore();
    }
  });

  it("removes the login when the link can't be made", async () => {
    const me = await login("me@gg.test", "superadmin");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    issueAccessLink.mockRejectedValueOnce(new Error("provider down"));
    const r = await team.inviteMember(as(me, "superadmin"), {
      email: "agent@gg.test",
      platformRole: "support_agent",
      agencyIds: [RD],
    });
    expect(r).toMatchObject({ ok: false, status: 500 });
    expect(await usersCalled("agent@gg.test")).toEqual([]);
    expect(await rows(sql`SELECT * FROM platform_member_agencies`)).toEqual([]);
    quiet.mockRestore();
  });

  it("refuses an assigned role with no agency, and roles the inviter can't give", async () => {
    const boss = await login("boss@gg.test", "admin");
    const admin = as(boss, "admin");
    expect(await team.inviteMember(admin, { email: "x@gg.test", platformRole: "support_agent" })).toMatchObject({ status: 400 });
    expect(await team.inviteMember(admin, { email: "x@gg.test", platformRole: "admin" })).toMatchObject({ status: 403 });
    expect(await team.inviteMember(admin, { email: "x@gg.test", platformRole: "superadmin" })).toMatchObject({ status: 403 });
    expect(await usersCalled("x@gg.test")).toEqual([]);
  });

  it("refuses an email that already has a login, whatever its case", async () => {
    const me = await login("me@gg.test", "superadmin");
    await login("taken@gg.test", "engineer");
    expect(await team.inviteMember(as(me, "superadmin"), { email: "Taken@GG.test", platformRole: "engineer" })).toMatchObject({
      status: 409,
    });
  });
});

describe("the routes", () => {
  const post = (body: unknown) =>
    inviteRoute.POST(
      new NextRequest("http://localhost/api/team", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const patch = (id: string, body: unknown) =>
    memberRoute.PATCH(
      new NextRequest(`http://localhost/api/team/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id }) },
    );

  it("🔴 accept Growth Guild's own agency id", async () => {
    const me = await login("me@gg.test", "superadmin");
    signedIn = as(me, "superadmin");

    const res = await post({ email: "agent@gg.test", platformRole: "support_agent", agencyIds: [HOME] });
    expect(res.status).toBe(201);
    const { id } = await res.json();
    expect(await rows(sql`SELECT agency_id::text AS a FROM platform_member_agencies WHERE user_id = ${id}`)).toEqual([{ a: HOME }]);

    expect((await patch(id, { platformRole: "onboarding_specialist", agencyIds: [HOME, RD] })).status).toBe(200);
    expect(await rows(sql`SELECT agency_id::text AS a FROM platform_member_agencies WHERE user_id = ${id} ORDER BY a`)).toEqual([
      { a: HOME },
      { a: RD },
    ]);
  });

  it("refuse a malformed id before it reaches the database", async () => {
    const me = await login("me@gg.test", "superadmin");
    signedIn = as(me, "superadmin");
    expect((await post({ email: "agent@gg.test", platformRole: "support_agent", agencyIds: ["not-an-id"] })).status).toBe(400);
    expect((await patch("not-an-id", { status: "disabled" })).status).toBe(404);
  });

  it("are for team managers only", async () => {
    const eng = await login("eng@gg.test", "engineer");
    const agent = await login("agent@gg.test", "support_agent");
    signedIn = as(eng, "engineer");
    expect((await post({ email: "x@gg.test", platformRole: "engineer" })).status).toBe(403);
    expect((await patch(agent, { status: "disabled" })).status).toBe(403);
    expect(await usersCalled("x@gg.test")).toEqual([]);
  });
});

describe("🔴 the activity log says who acted", () => {
  it("stamps the manager on every team row, and names the person changed in the detail", async () => {
    const me = await login("me@gg.test", "superadmin");
    const s = as(me, "superadmin");
    const invite = await team.inviteMember(s, { email: "agent@gg.test", platformRole: "support_agent", agencyIds: [RD] });
    if (!invite.ok) throw new Error(invite.error);
    expect(await team.updateMember(s, invite.id, { platformRole: "support_lead" })).toEqual({ ok: true });
    expect(await team.updateMember(s, invite.id, { status: "disabled" })).toEqual({ ok: true });
    // Saving what is already there records nothing.
    expect(await team.updateMember(s, invite.id, { platformRole: "support_lead", status: "disabled" })).toEqual({ ok: true });

    const logged = await rows<{ action: string; metadata: Record<string, unknown> }>(
      sql`SELECT action, metadata FROM audit_log WHERE action LIKE 'team.%'`,
    );
    expect(logged.map((r) => r.action).sort()).toEqual(["team.disable", "team.invite", "team.role"]);
    for (const r of logged) {
      expect(r.metadata).toMatchObject({ actorUserId: me, actorEmail: "me@gg.test", email: "agent@gg.test" });
    }

    const shown = (await team.teamAudit()).filter((e) => e.action.startsWith("team."));
    expect(shown.map((e) => e.who)).toEqual(["me@gg.test", "me@gg.test", "me@gg.test"]);
    expect(shown.map((e) => e.detail).sort()).toEqual([
      "Changed agent@gg.test from Support agent to Support lead",
      "Disabled agent@gg.test",
      "Invited agent@gg.test as Support agent",
    ]);
  });

  it("shows a platform login being changed from the Users page, and nothing else from it", async () => {
    await login("me@gg.test", "superadmin");
    const peer = await login("peer@gg.test", "support_agent");
    await harness.db.execute(sql`
      INSERT INTO audit_log (action, target_type, target_id, metadata) VALUES
        ('user.update', 'user', ${peer}, ${JSON.stringify({ email: "peer@gg.test", changed: ["status=disabled"] })}::jsonb),
        ('user.delete', 'user', ${NOWHERE}, ${JSON.stringify({ email: "gone@gg.test", role: "superadmin" })}::jsonb),
        ('user.update', 'user', ${RD}, ${JSON.stringify({ email: "client@acme.test", changed: ["clients"] })}::jsonb)`);

    const details = (await team.teamAudit()).map((e) => e.detail);
    expect(details).toEqual(expect.arrayContaining(["Disabled peer@gg.test on the Users page", "Removed gone@gg.test's login"]));
    expect(details.join("\n")).not.toContain("client@acme.test");
  });

  it("describes each sign-in step, and who it was", async () => {
    const me = await login("me@gg.test", "superadmin");
    const steps = [
      { action: "auth.code_resent", metadata: { userId: me, email: "me@gg.test" } },
      { action: "auth.code_limited", metadata: { userId: me, email: "me@gg.test", reason: "too_many_codes" } },
      { action: "auth.code_limited", metadata: { userId: me, email: "me@gg.test", reason: "too_many_wrong" } },
      {
        action: "auth.login",
        metadata: { userId: me, email: "me@gg.test", role: "superadmin", twoStep: false, twoStepSkipped: "email_failed" },
      },
      { action: "auth.login", metadata: { shared: true, boundTo: "Me@GG.test", role: "superadmin", twoStep: true } },
      { action: "auth.login", metadata: { userId: me, email: "me@gg.test", role: "superadmin", twoStep: true } },
    ];
    for (const s of steps) {
      await harness.db.execute(sql`INSERT INTO audit_log (action, metadata) VALUES (${s.action}, ${JSON.stringify(s.metadata)}::jsonb)`);
    }
    // Someone else's sign-in is not the team's.
    await harness.db.execute(
      sql`INSERT INTO audit_log (action, metadata) VALUES ('auth.login', ${JSON.stringify({ email: "client@acme.test" })}::jsonb)`,
    );

    const shown = await team.teamAudit();
    expect(shown.map((e) => e.detail).sort()).toEqual(
      [
        "Asked for a new sign-in code",
        "Sign-in codes paused: too many requests",
        "Sign-in codes paused: too many wrong codes",
        "Signed in with password only: the code email couldn't be sent",
        "Signed in with the shared password",
        "Signed in (email code)",
      ].sort(),
    );
    expect(shown.every((e) => e.who?.toLowerCase() === "me@gg.test")).toBe(true);
  });
});

describe("🔴 who sees which agencies", () => {
  it("names them only for a team manager; everyone else gets a count", async () => {
    const boss = await login("boss@gg.test", "admin");
    const eng = await login("eng@gg.test", "engineer");
    const agent = await login("agent@gg.test", "support_agent");
    await harness.db.execute(sql`INSERT INTO platform_member_agencies (user_id, agency_id) VALUES (${agent}, ${RD})`);

    const forEngineer = await team.listTeam(as(eng, "engineer"));
    expect(forEngineer.find((m) => m.id === agent)).toMatchObject({ agencyCount: 1, agencies: null });
    expect(JSON.stringify(forEngineer)).not.toContain("Reflexion");
    expect(JSON.stringify(forEngineer)).not.toContain(RD);

    const forAdmin = await team.listTeam(as(boss, "admin"));
    expect(forAdmin.find((m) => m.id === agent)).toMatchObject({
      agencyCount: 1,
      agencies: [{ id: RD, name: "Reflexion Digital" }],
      canManage: true,
    });
  });
});

describe("a login whose stored role this code doesn't know", () => {
  it("is listed as having no access, and only a superadmin can fix it", async () => {
    // The CHECK refuses such a value; it can only come from a rollback or a hand edit.
    await harness.db.execute(sql`ALTER TABLE users DROP CONSTRAINT users_platform_role_check`);
    try {
      const odd = await login("odd@gg.test", "owner");
      const top = await login("top@gg.test", "superadmin");
      const boss = await login("boss@gg.test", "admin");

      expect((await team.listTeam(as(boss, "admin"))).find((m) => m.id === odd)).toMatchObject({ role: null, canManage: false });
      expect((await team.listTeam(as(top, "superadmin"))).find((m) => m.id === odd)).toMatchObject({ role: null, canManage: true });

      expect(await team.updateMember(as(boss, "admin"), odd, { status: "disabled" })).toMatchObject({ status: 403 });
      expect(await team.updateMember(as(top, "superadmin"), odd, { agencyIds: [RD] })).toMatchObject({ status: 400 });
      expect(await team.updateMember(as(top, "superadmin"), odd, { platformRole: "support_agent", agencyIds: [RD] })).toEqual({
        ok: true,
      });
      expect((await stateOf(odd)).platform_role).toBe("support_agent");
    } finally {
      await harness.db.execute(sql`DELETE FROM users WHERE platform_role = 'owner'`);
      await harness.db.execute(sql`
        ALTER TABLE users ADD CONSTRAINT users_platform_role_check CHECK (
          platform_role IS NULL OR platform_role IN
            ('superadmin', 'admin', 'support_lead', 'onboarding_specialist', 'support_agent', 'engineer'))`);
    }
  });
});

describe("an invite's status", () => {
  it("says whether the invite email really went", async () => {
    const me = await login("me@gg.test", "superadmin");
    const s = as(me, "superadmin");
    issueAccessLink.mockImplementationOnce(async ({ user }: { user: { id: string } }) => ({
      kind: "invite",
      url: `http://localhost/invite?token=${user.id}`,
      expiresAt: new Date().toISOString(),
      lifetime: "7 days",
      emailed: false,
      emailProblem: "Email isn't set up on this deployment, so nothing was sent.",
    }));
    expect(await team.inviteMember(s, { email: "quiet@gg.test", platformRole: "engineer" })).toMatchObject({ ok: true });
    expect(await team.inviteMember(s, { email: "loud@gg.test", platformRole: "engineer" })).toMatchObject({ ok: true });

    const list = await team.listTeam(s);
    expect(list.find((m) => m.email === "quiet@gg.test")).toMatchObject({ status: "invited", inviteEmailed: false });
    expect(list.find((m) => m.email === "loud@gg.test")).toMatchObject({ status: "invited", inviteEmailed: true });
  });
});
