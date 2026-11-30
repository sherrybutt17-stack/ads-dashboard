import { NextResponse } from "next/server";
import { getSessionUser, isAgencyOperator } from "@/lib/auth";
import {
  effectivePlatformRole,
  isPlatformLogin,
  mayManageMember,
  platformCan,
  type PlatformRole,
} from "@/lib/platform-roles";
import type { SessionPayload } from "@/lib/session";
import type { User } from "@/db/schema";
import { getUserInAgency } from "@/lib/users";
import { mayAdminister } from "@/lib/roles";

/**
 * May this session run its OWN agency — its logins (Users), its settings,
 * email domain and metrics, and adding clients to it?
 *
 * An agency operator always may: it is their book. A platform login only with
 * `home.manage` (superadmin and admin).
 *
 * 🔴 "Own agency" means something different for the platform team. Every
 * platform login lives in ONE agency, Growth Guild's, so for a support agent
 * "my agency" is the agency that holds the whole team's logins and settings
 * — and a new client created there is filed under it, outside an assigned
 * member's scope. `requestAllowedFor` (run by `getSessionUser`) already
 * refuses those requests; this is the same rule for pages, the sidebar, and a
 * handler's own clear answer.
 */
export function mayRunOwnAgency(session: SessionPayload | null | undefined): boolean {
  if (!session || !isAgencyOperator(session)) return false;
  return !isPlatformLogin(session) || platformCan(session, "home.manage");
}

/**
 * The 403 a home-agency handler gives a role without `home.manage`, or null
 * when the session may go on. Call it after the operator check.
 */
export function ownAgencyDenied(
  session: SessionPayload | null | undefined,
  what = "change Growth Guild's own settings",
): NextResponse | null {
  if (mayRunOwnAgency(session)) return null;
  return NextResponse.json({ error: `Your role can't ${what}.` }, { status: 403 });
}

/**
 * Where a session starts. The client list for everyone who can open it; for a
 * platform role that can't, the first page of the sidebar it can open
 * (`AgencyShell` lists them in this order). Team & roles opens for every
 * platform role, so it is the floor.
 */
export function platformLandingPath(session: SessionPayload | null | undefined): string {
  if (!isPlatformLogin(session) || platformCan(session, "clients.view")) return "/";
  if (platformCan(session, "agencies.view")) return "/agencies";
  if (platformCan(session, "integrations.view")) return "/integrations";
  if (platformCan(session, "support.view")) return "/support";
  return "/team";
}

/**
 * May `viewer` manage the platform-team login holding `target`?
 *
 * The team ladder (`mayManageMember`), read from both effective roles. A
 * target whose stored role this code does not know is managed by nobody here:
 * guessing a rank for it would be guessing who may take it over.
 */
export function mayManagePlatformLogin(
  viewer: SessionPayload | null | undefined,
  target: { role: string; platformRole: string | null },
): boolean {
  const targetRole = effectivePlatformRole({
    role: target.role,
    platformRole: target.platformRole as PlatformRole | null,
  });
  return targetRole !== null && mayManageMember(effectivePlatformRole(viewer), targetRole);
}

/**
 * The user at `id`, if the caller may administer them.
 *
 * 🔴 Both `/api/users/[id]` handlers did `staffOnly()` then `getUserById(id)` —
 * an IDOR on a guessed uuid that could reset another agency's admin password,
 * disable their account, or delete it outright. The role check said the caller
 * was somebody; nothing said the user was theirs.
 *
 * 🔴 And "theirs" is not enough on its own. Being in the same agency let an
 * `agency` operator manage the `superadmin` beside them — set its password and
 * sign in as it. `mayAdminister` applies the same downward rule that creation
 * does; see the note on it in `roles.ts`.
 *
 * Shared by every route that acts on one login, so none of them can do the
 * tenant half without the rank half. Returns a discriminated result rather
 * than throwing, so no handler can perform half of it.
 */
export async function requireUser(
  id: string,
): Promise<
  { target: User; session: SessionPayload } | { denied: NextResponse }
> {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) {
    return {
      denied: NextResponse.json({ error: "forbidden" }, { status: 403 }),
    };
  }
  /*
   * 🔴 Growth Guild's own logins are for `home.manage` (see `mayRunOwnAgency`).
   *
   * Every platform login's home agency holds the rest of the team, so without
   * this the Users page would let any platform role — a support agent
   * included — reset an admin's password or disable a superadmin. Asked before
   * the lookup, so a refused role learns nothing about which ids exist.
   */
  const refused = ownAgencyDenied(session, "manage Growth Guild's logins");
  if (refused) return { denied: refused };

  const target = await getUserInAgency(session!.agencyId, id);
  // One answer for "no such user" and "not yours" — see `getUserInAgency`.
  if (!target) {
    return {
      denied: NextResponse.json({ error: "Not found" }, { status: 404 }),
    };
  }
  /*
   * 🔴 The platform team has its own ladder (`platform-roles.ts`): a platform
   * login is managed only by someone the ladder puts above it — or, for a
   * superadmin, beside it. Everyone else is sent to Team & roles.
   */
  if (isPlatformLogin(target) && !mayManagePlatformLogin(session, target)) {
    return {
      denied: NextResponse.json({ error: "Manage platform team members from Team & roles." }, { status: 403 }),
    };
  }
  if (!mayAdminister(session!.role, target.role)) {
    /*
     * 403, not 404: the login is on this operator's own Users page, so its
     * existence is no secret. What they lack is the rank to manage it.
     */
    return {
      denied: NextResponse.json(
        { error: `You can't manage a ${target.role} login.` },
        { status: 403 },
      ),
    };
  }
  return { target, session: session! };
}
