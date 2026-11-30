import { AppShell } from "@/components/AppShell";
import { SideNav, type NavItem } from "@/components/SideNav";
import type { SessionPayload } from "@/lib/session";
import { isAgencyOperator, isSuperadmin } from "@/lib/auth";
import { roleLabel } from "@/lib/roles";
import { ROLE_INFO, effectivePlatformRole, platformCan } from "@/lib/platform-roles";
import { mayRunOwnAgency } from "@/lib/user-access";

/**
 * The frame plus the sidebar, for the agency-side pages.
 *
 * The roll-up, Settings, Users and Audit all want the same navigation, and
 * before this each one built its own header row — which is how they drifted:
 * the roll-up offered Users / Audit log / Settings, Settings offered a back
 * arrow, and Audit offered nothing at all, so the only reliable way to reach
 * Users from Audit was the browser's back button. One definition here is what
 * stops that happening again.
 *
 * ── What appears, and for whom ────────────────────────────────────────
 *
 * 🔴 The item list is derived from the session, not filtered in the markup.
 * Users, Audit log and Settings are agency-operator pages; a client-role user
 * who reaches them is redirected, so offering them the links would be showing
 * someone four doors and then locking three. They get the client list alone,
 * which for them is the list of dashboards shared with their account.
 *
 * 🔴 Users, Settings and "Add client" act on the session's OWN agency. For the
 * platform team that is Growth Guild's, which holds every team member's
 * login, so they follow `home.manage` (`mayRunOwnAgency`), not `team.manage`
 * and not merely being an operator.
 */


export function AgencyShell({
  session,
  brandName,
  action,
  children,
}: {
  session: SessionPayload | null;
  /** The agency's own name, from `agencies.name`. Falls back to the product. */
  brandName?: string | null;
  /** "Add client" — a primary action that belongs beside the destinations. */
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  const staff = isAgencyOperator(session);
  const ownAgency = mayRunOwnAgency(session);
  const name = brandName?.trim() || "Dashboard";
  const platformRole = effectivePlatformRole(session);
  const platform = isSuperadmin(session);

  const clientsItem: NavItem = {
    href: "/",
    // Exact: every path in the app starts with a slash, so a prefix match
    // here would light this pill up on every page at once.
    exact: true,
    label: staff ? "Clients" : "Dashboards",
    icon: "grid",
  };

  /*
   * Platform team: one link per page their role can open (`platform-roles.ts`).
   * Every page re-checks; this only stops offering doors that are locked.
   * The order is the one `platformLandingPath` walks to find a start page.
   */
  const items: NavItem[] = platform
    ? [
        ...(platformCan(session, "clients.view") ? [clientsItem] : []),
        ...(platformCan(session, "agencies.view")
          ? [{ href: "/agencies", label: "Agencies", icon: "layers" } as NavItem]
          : []),
        ...(platformCan(session, "integrations.view")
          ? [{ href: "/integrations", label: "Integrations", icon: "plug" } as NavItem]
          : []),
        ...(platformCan(session, "support.view")
          ? [{ href: "/support", label: "Support inbox", icon: "help" } as NavItem]
          : []),
        { href: "/team", label: "Team & roles", icon: "lock" },
        ...(platformCan(session, "audit.view")
          ? [{ href: "/audit", label: "Audit log", icon: "shield" } as NavItem]
          : []),
        ...(ownAgency
          ? ([
              { href: "/users", label: "Users", icon: "users" },
              { href: "/settings", label: "Settings", icon: "settings" },
            ] as NavItem[])
          : []),
      ]
    : [
        clientsItem,
        ...(staff
          ? ([
              { href: "/users", label: "Users", icon: "users" },
              { href: "/audit", label: "Audit log", icon: "shield" },
              { href: "/support", label: "Support", icon: "help" },
              { href: "/settings", label: "Settings", icon: "settings" },
            ] as NavItem[])
          : []),
      ];

  return (
    <AppShell
      nav={
        <SideNav
          brandMark="◆"
          brandName={name}
          items={items}
          /*
           * A platform login reads its team role ("Superadmin" for one with no
           * stored role). One whose role this code does not know is never
           * signed in (`getSessionUser`), and is not labelled as anything.
           */
          roleLabel={platform ? (platformRole ? ROLE_INFO[platformRole].label : null) : roleLabel(session?.role)}
          action={ownAgency ? action : undefined}
        />
      }
    >
      {children}
    </AppShell>
  );
}
