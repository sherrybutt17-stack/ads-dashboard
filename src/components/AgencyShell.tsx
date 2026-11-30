import { AppShell } from "@/components/AppShell";
import { SideNav } from "@/components/SideNav";
import type { SessionPayload } from "@/lib/session";
import { mayRunOwnAgency } from "@/lib/user-access";
import { agencyNavGroups, personNameFor, sessionRoleLabel } from "@/lib/nav-groups";
import { PRODUCT_NAME } from "@/lib/brand";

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
 *
 * 🔴 Billing appears ONLY for an agency login whose agency is on the
 * self-serve (Verispend) plans — `billingGateForSession` answers "exempt" for
 * every other session, and for every agency that existed before those plans
 * shipped, so their sidebar is exactly what it was. Async for that one lookup;
 * it never throws, and a fault is read as "exempt" here too.
 */


export async function AgencyShell({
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
  const ownAgency = mayRunOwnAgency(session);
  const name = brandName?.trim() || PRODUCT_NAME;
  const [groups, personName] = await Promise.all([agencyNavGroups(session), personNameFor(session)]);
  /*
   * The context block names the agency the page belongs to. On the team's own
   * pages ("Verispend admin") the sidebar's Admin heading already says so, and
   * a tile reading "VA" would only repeat the wordmark above it.
   */
  const context = name === `${PRODUCT_NAME} admin` || name === PRODUCT_NAME ? null : name;

  return (
    <AppShell
      nav={
        <SideNav
          brandMark={initialsOf(name)}
          brandName={context}
          groups={groups}
          personName={personName}
          roleLabel={sessionRoleLabel(session)}
          action={ownAgency ? action : undefined}
        />
      }
    >
      {children}
    </AppShell>
  );
}

/** Up to two initials for the agency tile: "Growth Guild" → "GG". */
function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const two = parts.length > 1 ? parts[0][0] + parts[1][0] : (parts[0] ?? "").slice(0, 2);
  return two.toUpperCase() || "•";
}
