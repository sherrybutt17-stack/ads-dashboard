import "server-only";
import { and, desc, eq, inArray, isNull, like, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { agencies, auditLog, platformMemberAgencies, users, type User } from "@/db/schema";
import { invitesConfigured, isPendingInvite } from "@/lib/invites";
import { issueAccessLink, type IssuedLink } from "@/lib/access-links";
import { createUser, deleteUser, getUserByEmail, inviterNameFor } from "@/lib/users";
import * as audit from "@/lib/audit";
import {
  PLATFORM_ROLES,
  ROLE_INFO,
  assignablePlatformRoles,
  effectivePlatformRole,
  isPlatformRoleName,
  mayManageMember,
  platformCan,
  type PlatformRole,
} from "@/lib/platform-roles";
import type { SessionPayload } from "@/lib/session";
import type { MemberStatus, TeamAuditEntry, TeamMember } from "@/lib/team-shared";

/**
 * The platform team: every `superadmin` / `staff` login, with its role,
 * assigned agencies and two-step state. Read by every team member; changed
 * only within `mayManageMember`. Every change is audited here, with who made
 * it, rather than left to each route to remember.
 */

const PLATFORM_LOGIN_ROLES = ["superadmin", "staff"] as const;

/**
 * Any 8-4-4-4-12 hex id.
 *
 * 🔴 Not zod's `.uuid()`, which demands the RFC version and variant bits. The
 * platform's own agency is `00000000-0000-0000-0000-000000000001`
 * (`BOOTSTRAP_AGENCY_ID`) and has neither, so under `.uuid()` no support role
 * could ever be given Growth Guild's agency. Whether an id is real is checked
 * against the table; this only keeps a malformed one from reaching Postgres.
 */
export const ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AuditContext = { ip: string | null; userAgent: string | null };
const NO_CONTEXT: AuditContext = { ip: null, userAgent: null };

type Failure = { ok: false; error: string; status: number };
const fail = (status: number, error: string): Failure => ({ ok: false, error, status });

export type TeamResult = { ok: true } | Failure;

type LoginRow = { role: string; platformRole: string | null; status: string };

const roleOf = (r: Pick<LoginRow, "role" | "platformRole">): PlatformRole | null =>
  effectivePlatformRole({ role: r.role, platformRole: r.platformRole as PlatformRole | null });

/**
 * An active login with superadmin power: no stored role (every login from
 * before roles existed) or a stored "superadmin". `isActiveSuperadmin` is the
 * same test in code, and the two must agree.
 */
const ACTIVE_SUPERADMIN = and(
  inArray(users.role, [...PLATFORM_LOGIN_ROLES]),
  eq(users.status, "active"),
  or(isNull(users.platformRole), eq(users.platformRole, "superadmin")),
);

function isActiveSuperadmin(r: LoginRow): boolean {
  return (
    (PLATFORM_LOGIN_ROLES as readonly string[]).includes(r.role) &&
    r.status === "active" &&
    (r.platformRole === null || r.platformRole === "superadmin")
  );
}

/**
 * May `manager` change a login whose role is `target`? The ladder, plus: a
 * login whose role this code doesn't know can be fixed only by a superadmin,
 * because nobody can tell how far up the ladder it was meant to sit.
 */
function mayManageTarget(manager: PlatformRole | null, target: PlatformRole | null): boolean {
  return target === null ? manager === "superadmin" : mayManageMember(manager, target);
}

/** Who is making a team change: stamped on every `team.*` audit row. */
export async function teamActor(session: SessionPayload): Promise<{ actorUserId: string; actorEmail: string | null }> {
  // The first-run shared session has no row, and "shared" is no uuid to look up.
  if (!ID_SHAPE.test(session.userId)) return { actorUserId: session.userId, actorEmail: null };
  const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, session.userId)).limit(1);
  return { actorUserId: session.userId, actorEmail: u?.email ?? null };
}

export async function listTeam(viewer: SessionPayload | null): Promise<TeamMember[]> {
  const manager = effectivePlatformRole(viewer);
  /*
   * 🔴 Which agencies each member works in is for the people who set it.
   * Everyone else on the team gets a count; the names are dropped here, so
   * they never reach that viewer's browser.
   */
  const showAgencies = platformCan(viewer, "team.manage");
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      platformRole: users.platformRole,
      status: users.status,
      lastLoginAt: users.lastLoginAt,
      emailVerifiedAt: users.emailVerifiedAt,
      twoStepAt: users.twoStepAt,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(inArray(users.role, [...PLATFORM_LOGIN_ROLES]))
    .orderBy(users.createdAt);

  const assignments = rows.length
    ? await db
        .select({ userId: platformMemberAgencies.userId, agencyId: agencies.id, name: agencies.name })
        .from(platformMemberAgencies)
        .innerJoin(agencies, eq(agencies.id, platformMemberAgencies.agencyId))
        .where(inArray(platformMemberAgencies.userId, rows.map((r) => r.id)))
        .orderBy(agencies.name)
    : [];
  const emailed = await inviteEmailState(
    rows.filter((r) => r.status !== "disabled" && isPendingInvite(r)).map((r) => r.id),
  );

  const rank = (r: PlatformRole | null) => (r === null ? PLATFORM_ROLES.length : PLATFORM_ROLES.indexOf(r));
  return rows
    .map((r): TeamMember => {
      // Null for a stored role this code doesn't know: shown as "No access".
      const role = roleOf(r);
      const mine = assignments.filter((a) => a.userId === r.id);
      const pending = isPendingInvite(r);
      const status: MemberStatus =
        r.status === "disabled" ? "disabled" : pending ? "invited" : r.twoStepAt ? "active" : "needs_two_step";
      return {
        id: r.id,
        name: r.name,
        email: r.email,
        role,
        roleIsDefault: !r.platformRole,
        agencyCount: mine.length,
        agencies: showAgencies ? mine.map((a) => ({ id: a.agencyId, name: a.name })) : null,
        twoStep: Boolean(r.twoStepAt),
        lastActiveAt: r.lastLoginAt?.toISOString() ?? null,
        invitedAt: r.createdAt.toISOString(),
        status,
        inviteEmailed: status === "invited" ? (emailed.get(r.id) ?? null) : null,
        isYou: r.id === viewer?.userId,
        canManage: r.id !== viewer?.userId && mayManageTarget(manager, role),
      };
    })
    .sort((a, b) => rank(a.role) - rank(b.role) || (a.name ?? a.email).localeCompare(b.name ?? b.email));
}

/** Audit rows that send an invite email, each recording whether it went. */
const INVITE_ACTIONS = ["team.invite", "user.invite", "user.invite_resent"];

/**
 * For each waiting invite, whether its newest invite email went out — read
 * from `emailed` on the audit row every invite and re-send writes. Absent when
 * nothing recorded it.
 */
async function inviteEmailState(userIds: string[]): Promise<Map<string, boolean>> {
  if (userIds.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([auditLog.targetId], {
      userId: auditLog.targetId,
      emailed: sql<string | null>`${auditLog.metadata}->>'emailed'`,
    })
    .from(auditLog)
    .where(and(inArray(auditLog.action, INVITE_ACTIONS), inArray(auditLog.targetId, userIds)))
    .orderBy(auditLog.targetId, desc(auditLog.at));
  const out = new Map<string, boolean>();
  for (const r of rows) if (r.userId && r.emailed !== null) out.set(r.userId, r.emailed === "true");
  return out;
}

/**
 * Team changes, sign-ins, and Users-page changes to platform logins, newest
 * first.
 *
 * "Who" is whoever acted: the manager for a team or Users-page change (the
 * person changed is named in the detail), the person themself for a sign-in.
 */
export async function teamAudit(limit = 60): Promise<TeamAuditEntry[]> {
  const team = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(inArray(users.role, [...PLATFORM_LOGIN_ROLES]));
  const ids = team.map((t) => t.id);
  const emails = team.map((t) => t.email);
  if (ids.length === 0) return [];

  const rows = await db
    .select({
      id: auditLog.id,
      at: auditLog.at,
      action: auditLog.action,
      targetId: auditLog.targetId,
      metadata: auditLog.metadata,
      ip: auditLog.ip,
    })
    .from(auditLog)
    .where(
      or(
        like(auditLog.action, "team.%"),
        // The Users page can manage platform logins too. A deleted login is
        // gone from `users`, so its row is known by the role it recorded.
        and(
          like(auditLog.action, "user.%"),
          or(
            inArray(auditLog.targetId, ids),
            inArray(sql`${auditLog.metadata}->>'role'`, [...PLATFORM_LOGIN_ROLES]),
          ),
        ),
        and(
          like(auditLog.action, "auth.%"),
          or(
            inArray(sql`${auditLog.metadata}->>'userId'`, ids),
            // As typed at sign-in, so not necessarily lower case.
            inArray(sql`lower(${auditLog.metadata}->>'email')`, emails),
            // The shared password names the account it signed in as.
            inArray(sql`lower(${auditLog.metadata}->>'boundTo')`, emails),
          ),
        ),
      ),
    )
    .orderBy(desc(auditLog.at))
    .limit(limit);

  const emailOf = new Map(team.map((t) => [t.id, t.email]));
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  return rows.map((r) => {
    const m = (r.metadata ?? {}) as Record<string, unknown>;
    const byId = (v: unknown) => (text(v) ? (emailOf.get(text(v)!) ?? null) : null);
    const who = r.action.startsWith("auth.")
      ? (text(m.email) ?? text(m.boundTo) ?? byId(m.userId))
      : (text(m.actorEmail) ?? byId(m.actorUserId) ?? (m.actorUserId === "shared" ? "Shared password" : null));
    return {
      id: r.id,
      at: r.at.toISOString(),
      action: r.action,
      who,
      detail: describeAudit(r.action, m),
      ip: r.ip,
    };
  });
}

function describeAudit(action: string, m: Record<string, unknown>): string {
  const role = (r: unknown) =>
    isPlatformRoleName(r) ? ROLE_INFO[r].label : typeof r === "string" && r ? r : "an unknown role";
  const target = typeof m.email === "string" && m.email ? m.email : "a member";
  switch (action) {
    case "auth.login":
      if (m.twoStepSkipped) {
        return m.shared
          ? "Signed in with the shared password only: the code email couldn't be sent"
          : "Signed in with password only: the code email couldn't be sent";
      }
      if (m.shared) return "Signed in with the shared password";
      return m.twoStep ? "Signed in (email code)" : "Signed in";
    case "auth.code_sent":
      return "Password accepted, sign-in code emailed";
    case "auth.code_resent":
      return "Asked for a new sign-in code";
    case "auth.code_wrong":
      return "Wrong sign-in code entered";
    case "auth.code_failed":
      return m.reason === "email_busy"
        ? "Sign-in code not sent: the email service was busy (asked to try again)"
        : m.reason === "email_quota"
          ? "Sign-in code not sent: the email account's sending limit is used up (asked to try later)"
          : "Sign-in code could not be emailed";
    case "auth.code_limited":
      return m.reason === "too_many_codes"
        ? "Sign-in codes paused: too many requests"
        : m.reason === "too_many_wrong"
          ? "Sign-in codes paused: too many wrong codes"
          : "Sign-in codes paused";
    case "auth.login_failed":
      return "Wrong password";
    case "team.invite":
      return `Invited ${m.email ?? "someone"} as ${role(m.role)}`;
    case "team.role":
      return `Changed ${target} from ${role(m.from)} to ${role(m.to)}`;
    case "team.agencies":
      return `Set ${target}'s agencies (${m.count ?? 0})`;
    case "team.disable":
      return `Disabled ${target}`;
    case "team.enable":
      return `Re-enabled ${target}`;
    case "team.remove":
      return `Removed ${target}`;
    case "user.invite":
      return `Invited ${m.email ?? "someone"} from the Users page`;
    case "user.invite_resent":
      return `Sent ${target} a new invite link`;
    case "user.password_link":
      return `Sent ${target} a link to set a new password`;
    case "user.update": {
      const changed = Array.isArray(m.changed) ? m.changed : [];
      if (changed.includes("status=disabled")) return `Disabled ${target} on the Users page`;
      if (changed.includes("status=active")) return `Re-enabled ${target} on the Users page`;
      return `Changed ${target} on the Users page`;
    }
    case "user.delete":
      return `Removed ${target}'s login`;
    default:
      return action;
  }
}

export async function agencyOptions(): Promise<{ id: string; name: string }[]> {
  return db.select({ id: agencies.id, name: agencies.name }).from(agencies).orderBy(agencies.name);
}

export interface InviteInput {
  email: string;
  name?: string;
  platformRole: PlatformRole;
  agencyIds?: string[];
}

export type InviteResult = { ok: true; id: string; link: IssuedLink | null } | Failure;

/**
 * Invite a platform-team member, strictly down the ladder.
 *
 * 🔴 All or nothing. A platform login with no stored role is a full
 * superadmin, so a half-made invite is the most powerful login there is.
 * Everything that can be refused is refused BEFORE the row exists; the role
 * goes in the same insert as the login; and if anything after that insert
 * fails, the login is deleted again.
 */
export async function inviteMember(
  session: SessionPayload,
  input: InviteInput,
  ctx: AuditContext = NO_CONTEXT,
): Promise<InviteResult> {
  if (!platformCan(session, "team.manage")) return fail(403, "Your role can't invite team members.");
  const role = input.platformRole;
  if (!assignablePlatformRoles(effectivePlatformRole(session)).includes(role)) {
    return fail(403, `You can't give the ${ROLE_INFO[role].label} role.`);
  }
  // Assignments only mean something for an assigned-scope role.
  const scoped = ROLE_INFO[role].scope === "assigned";
  const agencyIds = scoped ? [...new Set(input.agencyIds ?? [])] : [];
  if (scoped && agencyIds.length === 0) return fail(400, "Pick at least one agency for this role.");
  if (agencyIds.length) {
    const known = await db.select({ id: agencies.id }).from(agencies).where(inArray(agencies.id, agencyIds));
    if (known.length !== agencyIds.length) return fail(400, "One of those agencies doesn't exist.");
  }
  // Without a signing secret no link can be minted, and the login would sit
  // in the list looking invited with no way to ever set it up.
  if (!invitesConfigured()) return fail(503, "Invites need AUTH_SECRET (or ENCRYPTION_KEY) set on the server.");
  if (await getUserByEmail(input.email)) return fail(409, "Someone with that email already has a login.");

  const actor = await teamActor(session);
  let user: User;
  try {
    // Platform logins live in the inviter's home agency, like every superadmin.
    user = await createUser({
      agencyId: session.agencyId,
      email: input.email,
      role: "superadmin",
      name: input.name,
      // Stored even for "superadmin": no stored role is only for older logins.
      platformRole: role,
    });
  } catch (err) {
    if (isUniqueViolation(err)) return fail(409, "Someone with that email already has a login.");
    console.error("[team] invite: could not create the login", err);
    return fail(500, "Could not create the invite.");
  }

  let link: IssuedLink | null;
  try {
    if (agencyIds.length) {
      await db.insert(platformMemberAgencies).values(agencyIds.map((agencyId) => ({ userId: user.id, agencyId })));
    }
    link = await issueAccessLink({
      user,
      kind: "invite",
      inviterName: await inviterNameFor(session.userId),
      clientNames: [],
    });
  } catch (err) {
    console.error("[team] invite: could not finish, removing the new login", err);
    // Its agency assignments go with it (ON DELETE CASCADE).
    await deleteUser(user.id).catch((e) => console.error(`[team] invite: could not remove login ${user.id}`, e));
    return fail(500, "Could not create the invite.");
  }

  await audit.record({
    action: "team.invite",
    targetType: "user",
    targetId: user.id,
    agencyId: session.agencyId || null,
    // 🔴 Never the link's URL: it IS the credential until it is used.
    metadata: { email: user.email, role, agencies: agencyIds.length, emailed: link?.emailed ?? false, ...actor },
    ...ctx,
  });
  return { ok: true, id: user.id, link };
}

export interface MemberChange {
  platformRole?: PlatformRole;
  agencyIds?: string[];
  status?: "active" | "disabled";
}

/**
 * Change a member's role, assigned agencies and/or status, and audit it.
 *
 * 🔴 Ladder checks against BOTH the current and the requested role: an admin
 * can't touch an admin, and can't turn a support agent into one either.
 *
 * 🔴 There is always at least one active superadmin, and that is decided
 * under a lock. The target, the manager and every active superadmin are
 * locked (FOR UPDATE) before anything is checked, so a concurrent change to
 * any of them waits for this one and is then judged on what it left behind.
 * Counting outside the lock let two superadmins demote each other at the same
 * moment: both counts saw two, both passed, and none was left. One statement
 * in id order makes two such changes queue rather than deadlock.
 */
export async function updateMember(
  session: SessionPayload,
  targetId: string,
  change: MemberChange,
  ctx: AuditContext = NO_CONTEXT,
): Promise<TeamResult> {
  if (!platformCan(session, "team.manage")) return fail(403, "Your role can't manage the team.");
  if (targetId === session.userId) {
    return fail(403, "You can't change your own role or access. Ask another superadmin.");
  }
  if (!ID_SHAPE.test(targetId)) return fail(404, "Not found");
  const managerId = ID_SHAPE.test(session.userId) ? session.userId : null;
  const actor = await teamActor(session);

  const done = await db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: users.id, email: users.email, role: users.role, platformRole: users.platformRole, status: users.status })
      .from(users)
      .where(
        and(
          inArray(users.role, [...PLATFORM_LOGIN_ROLES]),
          or(eq(users.id, targetId), managerId ? eq(users.id, managerId) : undefined, ACTIVE_SUPERADMIN),
        ),
      )
      .orderBy(users.id)
      .for("update");
    const t = locked.find((r) => r.id === targetId);
    if (!t) return fail(404, "Not found");

    // The manager's role as it stands now, not as it was when the request began.
    let manager = effectivePlatformRole(session);
    if (managerId) {
      const me = locked.find((r) => r.id === managerId);
      manager = me && me.status === "active" ? roleOf(me) : null;
    }
    const current = roleOf(t);
    if (!mayManageTarget(manager, current)) {
      return fail(
        403,
        current ? `You can't manage a ${ROLE_INFO[current].label}.` : "Only a superadmin can change a login with an unknown role.",
      );
    }
    if (change.platformRole && !mayManageMember(manager, change.platformRole)) {
      return fail(403, `You can't give the ${ROLE_INFO[change.platformRole].label} role.`);
    }
    const next = change.platformRole ?? current;
    if (next === null && change.agencyIds) return fail(400, "Choose a role for this login first.");

    const before = (
      await tx
        .select({ agencyId: platformMemberAgencies.agencyId })
        .from(platformMemberAgencies)
        .where(eq(platformMemberAgencies.userId, targetId))
    ).map((r) => r.agencyId);
    // What the assignments become; null leaves them as they are. Only an
    // assigned-scope role has any, so any other role's are cleared.
    let after: string[] | null = null;
    if (change.platformRole || change.agencyIds) {
      const scoped = next !== null && ROLE_INFO[next].scope === "assigned";
      if (!scoped) after = [];
      else if (change.agencyIds) after = [...new Set(change.agencyIds)];
      if (scoped && (after ?? before).length === 0) return fail(400, "Pick at least one agency for this role.");
    }
    if (after?.length) {
      const known = await tx.select({ id: agencies.id }).from(agencies).where(inArray(agencies.id, after));
      if (known.length !== after.length) return fail(400, "One of those agencies doesn't exist.");
    }

    const status = change.status ?? t.status;
    if (
      isActiveSuperadmin(t) &&
      !(next === "superadmin" && status === "active") &&
      locked.filter(isActiveSuperadmin).length <= 1
    ) {
      return fail(409, "There must always be at least one superadmin.");
    }

    const statusChanged = status !== t.status;
    if (change.platformRole || statusChanged) {
      await tx
        .update(users)
        .set({
          ...(change.platformRole ? { platformRole: change.platformRole } : {}),
          ...(statusChanged ? { status } : {}),
          updatedAt: new Date(),
        })
        .where(eq(users.id, targetId));
    }
    const agenciesChanged = after !== null && (after.length !== before.length || after.some((a) => !before.includes(a)));
    if (after !== null && agenciesChanged) {
      await tx.delete(platformMemberAgencies).where(eq(platformMemberAgencies.userId, targetId));
      if (after.length) {
        await tx.insert(platformMemberAgencies).values(after.map((agencyId) => ({ userId: targetId, agencyId })));
      }
    }
    return { ok: true as const, email: t.email, from: current, to: next, statusChanged, agenciesChanged, count: after?.length ?? 0 };
  });
  if (!done.ok) return done;

  // After the commit: a change that rolled back must not read as made.
  const base = { targetType: "user", targetId, agencyId: session.agencyId || null, ...ctx };
  const who = { email: done.email, ...actor };
  if (done.from !== done.to) {
    await audit.record({ ...base, action: "team.role", metadata: { ...who, from: done.from, to: done.to } });
  }
  if (change.agencyIds && done.agenciesChanged) {
    await audit.record({ ...base, action: "team.agencies", metadata: { ...who, count: done.count } });
  }
  if (done.statusChanged) {
    await audit.record({ ...base, action: change.status === "disabled" ? "team.disable" : "team.enable", metadata: who });
  }
  return { ok: true };
}

/**
 * Remove a platform-team login for good (the Users page's "Remove").
 *
 * 🔴 The same rules as `updateMember`, under the same row locks: the ladder,
 * never yourself, and never the last active superadmin — two superadmins
 * removing each other at the same moment must not leave the platform with
 * none. Audited as `team.remove` with the actor, after the commit.
 */
export async function removeMember(
  session: SessionPayload,
  targetId: string,
  ctx: AuditContext = NO_CONTEXT,
): Promise<TeamResult> {
  if (!platformCan(session, "team.manage")) return fail(403, "Your role can't manage the team.");
  if (targetId === session.userId) return fail(400, "You can't remove your own login.");
  if (!ID_SHAPE.test(targetId)) return fail(404, "Not found");
  const managerId = ID_SHAPE.test(session.userId) ? session.userId : null;
  const actor = await teamActor(session);

  const done = await db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: users.id, email: users.email, role: users.role, platformRole: users.platformRole, status: users.status })
      .from(users)
      .where(
        and(
          inArray(users.role, [...PLATFORM_LOGIN_ROLES]),
          or(eq(users.id, targetId), managerId ? eq(users.id, managerId) : undefined, ACTIVE_SUPERADMIN),
        ),
      )
      .orderBy(users.id)
      .for("update");
    const t = locked.find((r) => r.id === targetId);
    if (!t) return fail(404, "Not found");

    let manager = effectivePlatformRole(session);
    if (managerId) {
      const me = locked.find((r) => r.id === managerId);
      manager = me && me.status === "active" ? roleOf(me) : null;
    }
    const current = roleOf(t);
    if (!mayManageTarget(manager, current)) {
      return fail(
        403,
        current ? `You can't manage a ${ROLE_INFO[current].label}.` : "Only a superadmin can change a login with an unknown role.",
      );
    }
    if (isActiveSuperadmin(t) && locked.filter(isActiveSuperadmin).length <= 1) {
      return fail(409, "There must always be at least one superadmin.");
    }
    await tx.delete(users).where(eq(users.id, targetId));
    return { ok: true as const, email: t.email, role: current };
  });
  if (!done.ok) return done;

  await audit.record({
    targetType: "user",
    targetId,
    agencyId: session.agencyId || null,
    ...ctx,
    action: "team.remove",
    metadata: { email: done.email, role: done.role, ...actor },
  });
  return { ok: true };
}

/** A unique-constraint violation anywhere in the cause chain: drizzle wraps the driver's error. */
export function isUniqueViolation(err: unknown): boolean {
  for (let e = err, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    if ((e as { code?: unknown }).code === "23505") return true;
    if (e instanceof Error && /duplicate key|unique constraint/i.test(e.message)) return true;
  }
  return false;
}
