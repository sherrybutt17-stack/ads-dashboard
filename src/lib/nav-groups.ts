import type { NavGroup, NavItem } from "@/components/SideNav";
import type { SessionPayload } from "@/lib/session";
import { isAgencyOperator, isSuperadmin } from "@/lib/auth";
import { roleLabel } from "@/lib/roles";
import { ROLE_INFO, effectivePlatformRole, isPlatformLogin, platformCan } from "@/lib/platform-roles";
import { mayRunOwnAgency } from "@/lib/user-access";
import { billingGateForSession, type BillingGate } from "@/lib/verispend/access";
import { getUserById } from "@/lib/users";

/**
 * The sidebar's destinations for a session, grouped as the Verispend design
 * groups them, and shared by every page that shows the sidebar: the agency
 * pages (`AgencyShell`) and a client's pages (`ClientSideNav`), so the two can
 * never offer different doors again.
 *
 * 🔴 Derived from the session, not filtered in the markup. Users, Audit log and
 * Settings are agency-operator pages; a client-role login that reaches one is
 * redirected, so offering it the links would be showing four doors and
 * locking three. Every page re-checks; this only stops offering locked doors.
 *
 * 🔴 Users and Settings act on the session's OWN agency. For the platform team
 * that is Growth Guild's, which holds every team member's login, so they follow
 * `home.manage` (`mayRunOwnAgency`), not `team.manage`.
 *
 * 🔴 Billing appears ONLY for an agency login whose agency is on the
 * self-serve (Verispend) plans — `billingGateForSession` answers "exempt" for
 * every other session, and for every agency that existed before those plans.
 */
export async function agencyNavGroups(session: SessionPayload | null): Promise<NavGroup[]> {
  const staff = isAgencyOperator(session);
  const ownAgency = mayRunOwnAgency(session);
  const platform = isSuperadmin(session);
  // Agency logins only: the platform team's branch below never gets the item.
  const billingItem = !platform && staff && session?.role === "agency" ? await billingNavItem(session) : null;

  const clientsItem: NavItem = {
    href: "/",
    // Exact: every path starts with a slash, so a prefix match would light
    // this on every page at once.
    exact: true,
    label: staff ? "All clients" : "Dashboards",
  };

  if (platform) {
    // The order is the one `platformLandingPath` walks to find a start page.
    const admin: NavItem[] = [
      ...(platformCan(session, "clients.view") ? [clientsItem] : []),
      ...(platformCan(session, "agencies.view") ? [{ href: "/agencies", label: "Agencies" }] : []),
      ...(platformCan(session, "integrations.view") ? [{ href: "/integrations", label: "Integrations" }] : []),
      ...(platformCan(session, "support.view") ? [{ href: "/support", label: "Support inbox" }] : []),
      { href: "/team", label: "Team & roles" },
      ...(platformCan(session, "audit.view") ? [{ href: "/audit", label: "Audit log" }] : []),
    ];
    return [
      { heading: "Admin", items: admin },
      ...(ownAgency
        ? [
            {
              heading: "Own agency",
              items: [
                { href: "/users", label: "Users & access" },
                { href: "/settings", label: "Agency settings" },
              ],
            },
          ]
        : []),
    ];
  }

  if (!staff) return [{ items: [clientsItem] }];

  return [
    {
      items: [
        clientsItem,
        { href: "/users", label: "Users & access" },
        { href: "/audit", label: "Audit log" },
        ...(billingItem ? [billingItem] : []),
      ],
    },
    { heading: "Agency setup", items: [{ href: "/settings", label: "Agency settings" }] },
    { items: [{ href: "/support", label: "Help & support" }] },
  ];
}

/**
 * What the session is, in words, for the bottom of the sidebar: a platform
 * login reads its team role ("Superadmin" for one with no stored role); one
 * whose role this code does not know is never signed in (`getSessionUser`).
 */
export function sessionRoleLabel(session: SessionPayload | null): string | null {
  if (isPlatformLogin(session)) {
    const r = effectivePlatformRole(session);
    return r ? ROLE_INFO[r].label : null;
  }
  return roleLabel(session?.role);
}

/**
 * The signed-in person's name, for the bottom of the sidebar. The session
 * deliberately carries no name, so this is one primary-key read per page. A
 * failure shows the role alone rather than failing the page.
 */
export async function personNameFor(session: SessionPayload | null): Promise<string | null> {
  if (!session?.userId) return null;
  try {
    const user = await getUserById(session.userId);
    return user?.name?.trim() || user?.email || null;
  } catch {
    return null;
  }
}

/** Statuses that put the red dot on Billing: a payment problem, or dashboards switched off. */
const BILLING_WARN: ReadonlySet<string> = new Set(["past_due", "unpaid", "paused"]);

/**
 * The Billing item, or null — and null for every agency that is not on the
 * self-serve plans. `billingGateForSession` is cached per request, so the page
 * that rendered this shell and the shell share one lookup.
 */
async function billingNavItem(session: SessionPayload): Promise<NavItem | null> {
  let gate: BillingGate;
  try {
    gate = await billingGateForSession(session);
  } catch {
    // Contractually never thrown; a billing fault must not cost anyone their sidebar.
    return null;
  }
  if (gate.kind === "exempt") return null;
  const warn = gate.kind === "blocked" || (gate.kind === "ok" && BILLING_WARN.has(gate.status));
  return { href: "/billing", label: "Billing", warn };
}
