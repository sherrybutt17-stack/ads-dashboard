import type { PlatformRole } from "@/lib/platform-roles";

/** Team & roles types, shared by the server loader and the browser. */

export type MemberStatus = "active" | "needs_two_step" | "invited" | "disabled";

/**
 * How Team & roles names a login whose stored role this code doesn't know.
 * Such a login can't sign in at all (`getSessionUser` refuses it).
 */
export const UNKNOWN_ROLE_LABEL = "No access (unknown role)";

export interface TeamMember {
  id: string;
  name: string | null;
  email: string;
  /**
   * Null when the stored role is one this code doesn't know: the login has no
   * access, and only a superadmin may give it a role.
   */
  role: PlatformRole | null;
  /** No role stored (a login from before roles existed): reads as Superadmin. */
  roleIsDefault: boolean;
  /** How many agencies an assigned-scope member works in. */
  agencyCount: number;
  /**
   * Which agencies those are. Only sent to a viewer who manages the team;
   * null for everyone else, who sees the count alone.
   */
  agencies: { id: string; name: string }[] | null;
  /** Has completed an emailed sign-in code at least once. */
  twoStep: boolean;
  lastActiveAt: string | null;
  invitedAt: string;
  status: MemberStatus;
  /**
   * For an invite still waiting: whether the latest invite email went out.
   * Null when nothing recorded it (an invite from before this was tracked).
   */
  inviteEmailed: boolean | null;
  isYou: boolean;
  /** The viewer may change this member's role, agencies and status. */
  canManage: boolean;
}

export interface TeamAuditEntry {
  id: string;
  at: string;
  action: string;
  /** Who did it: the manager for a team change, the person for a sign-in. */
  who: string | null;
  detail: string;
  ip: string | null;
}
