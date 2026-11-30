/**
 * Platform-team roles: what each person on the platform team may do.
 *
 * Applies ONLY to platform logins (`superadmin`, legacy `staff`). Agency and
 * client logins are governed by their own role and tenancy, untouched here.
 *
 * Pure on purpose — no database import — so every rule below is unit-tested
 * rather than trusted. The places that enforce it:
 *   - `client-scope.ts` / `client-scope-sql.ts`  which clients a member can see
 *   - `audit-scope.ts`                           which audit rows
 *   - `getSessionUser` (auth.ts)                 `requestAllowedFor` on every request
 *   - each platform page                         `platformCan(...)` before loading
 */

export const PLATFORM_ROLES = [
  "superadmin",
  "admin",
  "support_lead",
  "onboarding_specialist",
  "support_agent",
  "engineer",
] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

export type Capability =
  /** Invite, change and disable platform-team members. */
  | "team.manage"
  /**
   * Run the platform team's OWN agency (Growth Guild's): its logins (Users),
   * its settings and email domain, and adding clients to it. Every platform
   * login lives in that agency, so this is not the same as working in an
   * agency's book — see `requestAllowedFor`.
   */
  | "home.manage"
  /** Open the Agencies page. */
  | "agencies.view"
  /** Open client dashboards and the client list (within scope). */
  | "clients.view"
  /** Change anything in an agency's book: connections, mappings, settings. */
  | "clients.edit"
  /** Open the Integrations page. */
  | "integrations.view"
  /** Read support tickets (within scope). */
  | "support.view"
  /** Reply to tickets and change their status. */
  | "support.reply"
  /** Read the platform audit log (within scope). */
  | "audit.view";

export interface RoleInfo {
  label: string;
  description: string;
  /** "all" agencies, or only those in `platform_member_agencies`. */
  scope: "all" | "assigned";
  /** Agencies column wording in Team & roles. */
  agencies: string;
  capabilities: readonly Capability[];
}

const EVERYTHING: readonly Capability[] = [
  "team.manage",
  "home.manage",
  "agencies.view",
  "clients.view",
  "clients.edit",
  "integrations.view",
  "support.view",
  "support.reply",
  "audit.view",
];

export const ROLE_INFO: Record<PlatformRole, RoleInfo> = {
  superadmin: {
    label: "Superadmin",
    description: "Everything, including adding, changing and removing other superadmins and admins.",
    scope: "all",
    agencies: "All",
    capabilities: EVERYTHING,
  },
  admin: {
    label: "Admin",
    description: "Everything except managing superadmins or other admins.",
    scope: "all",
    agencies: "All",
    capabilities: EVERYTHING,
  },
  support_lead: {
    label: "Support lead",
    description: "Works in every agency: fixes connections, answers and assigns tickets, reads the audit log.",
    scope: "all",
    agencies: "All",
    capabilities: [
      "agencies.view",
      "clients.view",
      "clients.edit",
      "integrations.view",
      "support.view",
      "support.reply",
      "audit.view",
    ],
  },
  onboarding_specialist: {
    label: "Onboarding specialist",
    description: "Sets up new agencies: connects accounts and maps pipelines, in assigned agencies only.",
    scope: "assigned",
    agencies: "Assigned",
    capabilities: ["clients.view", "clients.edit", "integrations.view", "support.view", "support.reply"],
  },
  support_agent: {
    label: "Support agent",
    description: "Answers tickets and looks into problems in assigned agencies. Can't change settings.",
    scope: "assigned",
    agencies: "Assigned",
    capabilities: ["clients.view", "integrations.view", "support.view", "support.reply"],
  },
  engineer: {
    label: "Engineer (read-only)",
    description: "Sees everything to debug problems. Can't change anything or reply to tickets.",
    scope: "all",
    agencies: "All · read-only",
    capabilities: ["agencies.view", "clients.view", "integrations.view", "support.view", "audit.view"],
  },
};

export function isPlatformRoleName(v: unknown): v is PlatformRole {
  return typeof v === "string" && (PLATFORM_ROLES as readonly string[]).includes(v);
}

/** The minimal session shape these rules read. */
export interface PlatformSession {
  role: string;
  platformRole?: PlatformRole | null;
  /** Agencies an assigned-scope member may work in. */
  platformAgencyIds?: readonly string[] | null;
}

const PLATFORM_LOGIN_ROLES = new Set(["superadmin", "staff"]);

/** Is this a platform-team login at all (whatever its platform role)? */
export function isPlatformLogin(session: { role: string } | null | undefined): boolean {
  return Boolean(session && PLATFORM_LOGIN_ROLES.has(session.role));
}

/**
 * The effective platform role of a session, or null.
 *
 * 🔴 No stored role means SUPERADMIN: every platform login that existed before
 * roles did keeps exactly the power it had — all of it, managing the rest of
 * the team included. Legacy `staff` predates tenancy and meant "all of it" too.
 *
 * 🔴 A stored value this code does not know grants NOTHING (null). It can only
 * come from a hand edit or a code rollback, and reading it as a powerful role
 * would hand out access nobody gave. `getSessionUser` refuses such a login
 * outright; returning null here keeps every other caller closed as well
 * (`platformCan` is false, `requestAllowedFor` refuses).
 */
export function effectivePlatformRole(session: PlatformSession | null | undefined): PlatformRole | null {
  if (!session || !PLATFORM_LOGIN_ROLES.has(session.role)) return null;
  const stored = session.platformRole;
  if (stored === null || stored === undefined || stored === ("" as string)) return "superadmin";
  return isPlatformRoleName(stored) ? stored : null;
}

export function platformCan(session: PlatformSession | null | undefined, cap: Capability): boolean {
  const role = effectivePlatformRole(session);
  return role !== null && ROLE_INFO[role].capabilities.includes(cap);
}

/**
 * Which agencies a platform member may work in: "all", a list, or none.
 * Non-platform sessions get null — their tenancy is decided elsewhere. A
 * platform login with an unusable role gets an empty list: nothing.
 */
export function platformAgencyScope(
  session: PlatformSession | null | undefined,
): "all" | readonly string[] | null {
  if (!isPlatformLogin(session)) return null;
  const role = effectivePlatformRole(session);
  if (!role) return [];
  if (ROLE_INFO[role].scope === "all") return "all";
  return session?.platformAgencyIds ?? [];
}

/**
 * May this platform member see a given agency's client data?
 * Assigned roles only their agencies; a role without `clients.view` none.
 */
export function platformMaySeeAgency(session: PlatformSession | null | undefined, agencyId: string): boolean {
  if (!platformCan(session, "clients.view")) return false;
  const scope = platformAgencyScope(session);
  return scope === "all" || (scope !== null && scope.includes(agencyId));
}

/**
 * Which roles a manager may give — and whose role they may change.
 *
 * 🔴 The escalation rule again (see `roles.ts`). A superadmin manages everyone,
 * other superadmins included; an admin manages everyone below admin and can
 * never make an admin or a superadmin. Nobody else manages the team.
 */
export function assignablePlatformRoles(manager: PlatformRole | null): PlatformRole[] {
  if (manager === "superadmin") return [...PLATFORM_ROLES];
  if (manager === "admin") return PLATFORM_ROLES.filter((r) => r !== "superadmin" && r !== "admin");
  return [];
}

export function mayManageMember(manager: PlatformRole | null, target: PlatformRole): boolean {
  return assignablePlatformRoles(manager).includes(target);
}

/** Is `path` the route `prefix` itself or a route under it? Never a sibling that merely starts the same. */
export function underPath(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The forms of a path the router may resolve: as sent, and percent-decoded.
 *
 * 🔴 The proxy stamps the path as the browser sent it, but Next resolves
 * routes on the DECODED path, so "/api/%75sers" reaches the Users route. Every
 * "this needs a capability" rule is checked against both forms; the few
 * "read-only roles may still do this" rules match the raw form only, so
 * encoding can never reach them. Null: a path that doesn't decode, which
 * nothing legitimate sends.
 */
function pathForms(path: string): string[] | null {
  if (!path.includes("%")) return [path];
  try {
    const decoded = decodeURIComponent(path);
    return decoded === path ? [path] : [path, decoded];
  } catch {
    return null;
  }
}

/**
 * Requests that act on the platform team's OWN agency rather than on a client
 * in someone's book: its logins, its settings and email domain, and creating
 * a client in it (a new client is always filed under the caller's agency).
 */
function isHomeAgencyRequest(method: string, path: string): boolean {
  if (underPath(path, "/api/users")) return true; // reads too: the login list is personal data
  if (underPath(path, "/api/agency")) return !SAFE_METHODS.has(method);
  if (path === "/api/clients") return !SAFE_METHODS.has(method);
  return false;
}

/**
 * May this platform member make this request at all? Checked by
 * `getSessionUser` on every request, with the method and path the proxy
 * stamped (`request-stamp.ts`).
 *
 *   - Not a platform login: not this gate's business (true).
 *   - A platform login whose role this code doesn't know: nothing (false).
 *   - The home agency's logins, settings and new clients: `home.manage` only.
 *   - Connection flows (`/api/oauth/...`) change a client's wiring on GET, so
 *     they need `clients.edit` like any other write.
 *   - Other reads pass; page-level and scope checks still apply.
 *   - Writes: `clients.edit` roles pass; read-only roles may still sign in and
 *     out, and reply to tickets when they have `support.reply`.
 *
 * 🔴 An empty path means the request did not come through the proxy, so the
 * write is refused unless the role may do every kind of write anyway.
 */
export function requestAllowedFor(
  session: PlatformSession | null | undefined,
  method: string,
  path: string,
): boolean {
  if (!isPlatformLogin(session)) return true;
  const role = effectivePlatformRole(session);
  if (!role) return false;
  const can = (cap: Capability) => ROLE_INFO[role].capabilities.includes(cap);
  const m = method.toUpperCase();
  const safe = SAFE_METHODS.has(m);
  const forms = pathForms(path);
  if (!forms) return false;

  if (!safe && path === "") return can("home.manage") && can("clients.edit");
  if (forms.some((p) => isHomeAgencyRequest(m, p)) && !can("home.manage")) return false;
  if (forms.some((p) => underPath(p, "/api/oauth")) && !can("clients.edit")) return false;
  if (safe) return true;

  if (can("clients.edit")) return true;
  if (path === "/api/logout" || underPath(path, "/api/auth")) return true;
  if (underPath(path, "/api/support") && can("support.reply")) return true;
  return false;
}
